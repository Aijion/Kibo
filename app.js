// Premium Personal Finance Manager Engine

// Global State
let db = {
    accounts: [],
    categories: {
        expense: [],
        income: []
    },
    investments: [],
    transactions: [],
    debts: [],
    budgets: {} // { categoryName: amount }
};

let trmRate = 4000; // Fallback USD to COP exchange rate
let apiRates = { COP: 4000, USD: 1, EUR: 0.92, MXN: 18.2, CLP: 930 }; // Global exchange rates relative to USD
let cryptoPrices = { btc: 60000, eth: 3000 }; // Fallback crypto prices in USD
let charts = { flow: null, portfolio: null };

// Google Drive Sync Configuration & State
// Reemplaza este Client ID por el tuyo propio creado en Google Cloud Console para tu dominio de producción.
const GOOGLE_CLIENT_ID = '731471687030-cpohmdlvu68iekq124nrgvviv9iqn62i.apps.googleusercontent.com';
let tokenClient;
let gapiInited = false;
let gisInited = false;
let googleAccessToken = null;
let googleUserEmail = null;
let googleUserName = null;
let googleUserPicture = null;
let loginTimeout = null;
let googleDrivePollingInterval = null;
let isSyncingInProgress = false;

// Dynamic currency converter helper
function convertCurrency(amount, from, to) {
    if (!from || !to || from === to) return amount;
    const rateFrom = apiRates[from] || 1;
    const rateTo = apiRates[to] || 1;
    
    // Convert to USD first, then to target currency
    const amountUSD = amount / rateFrom;
    return amountUSD * rateTo;
}

// Lifecycle Hook
document.addEventListener('DOMContentLoaded', async () => {
    loadDatabase();
    await fetchRates();
    initApp();
});

// 1. DATABASE MANAGEMENT
function loadDatabase() {
    const localDb = localStorage.getItem('control_finanzas_db');
    if (localDb) {
        db = JSON.parse(localDb);
        let migrated = false;

        // Migration: convert old flat budgets format to new keyed formats { "YYYY-MM": {...} }
        if (db.budgets && Object.keys(db.budgets).length > 0 && !Object.keys(db.budgets).some(k => k.match(/^\d{4}-\d{2}$/))) {
            const oldBudgets = { ...db.budgets };
            const now = new Date();
            const currentKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            db.budgets = {};
            db.budgets[currentKey] = oldBudgets;
            migrated = true;
        }

        // Migration: Add user preferences if missing
        if (!db.userPreferences) {
            db.userPreferences = {
                primaryCurrency: 'COP',
                favoriteCurrencies: ['COP', 'USD', 'EUR', 'MXN', 'CLP']
            };
            migrated = true;
        }

        // Migration: Convert account starting balances to Saldo Inicial transactions
        if (db.accounts && db.accounts.some(acc => 'startingBalance' in acc)) {
            if (!db.transactions) db.transactions = [];
            db.accounts.forEach(acc => {
                if ('startingBalance' in acc) {
                    const balance = Number(acc.startingBalance) || 0;
                    if (balance > 0) {
                        // Check if a starting balance transaction already exists to avoid duplicates
                        const exists = db.transactions.some(t => t.type === 'Saldo Inicial' && t.acc === acc.name);
                        if (!exists) {
                            db.transactions.push({
                                id: `starting-balance-${acc.name}-${Date.now()}`,
                                date: new Date().toISOString().slice(0, 10),
                                type: 'Saldo Inicial',
                                cat: 'Saldo Inicial',
                                desc: `Saldo inicial de la cuenta ${acc.name}`,
                                currency: acc.currency,
                                amount: balance,
                                acc: acc.name
                            });
                        }
                    }
                    delete acc.startingBalance;
                }
            });
            migrated = true;
        }

        // Migration: Convert investment asset quantities to Inversión (Depósito) transactions
        if (db.investments && db.investments.some(inv => 'qty' in inv || 'platform' in inv)) {
            if (!db.transactions) db.transactions = [];
            db.investments.forEach((inv, index) => {
                // Rename platform to accName if needed
                if ('platform' in inv) {
                    inv.accName = inv.platform;
                    delete inv.platform;
                }
                
                // Convert qty to unit transaction
                if ('qty' in inv) {
                    const quantity = Number(inv.qty) || 0;
                    if (quantity > 0) {
                        const exists = db.transactions.some(t => t.type === 'Inversión (Depósito)' && t.acc === inv.accName && t.cat === inv.ticker);
                        if (!exists) {
                            db.transactions.push({
                                id: `starting-qty-${inv.accName}-${inv.ticker}-${Date.now() + index}`,
                                date: new Date().toISOString().slice(0, 10),
                                type: 'Inversión (Depósito)',
                                cat: inv.ticker, // category is now the ticker (asset symbol!)
                                desc: `Cantidad inicial del activo ${inv.ticker}`,
                                currency: 'Unidades', // currency is Unidades
                                amount: quantity, // quantity of units
                                acc: inv.accName
                            });
                        }
                    }
                    delete inv.qty;
                }

                // Add unitPrice and delete manualValuation if present
                if (!('unitPrice' in inv)) {
                    const valuation = Number(inv.manualValuation) || 0;
                    inv.unitPrice = valuation > 0 ? valuation : (inv.ticker === 'BTC' ? cryptoPrices.btc : (inv.ticker === 'ETH' ? cryptoPrices.eth : 100));
                }
                if ('manualValuation' in inv) {
                    delete inv.manualValuation;
                }
            });
            migrated = true;
        }

        // Migration: Repair existing transactions with old currency/category format or undefined description
        if (db.transactions) {
            db.transactions.forEach(t => {
                if (t.type && t.type.startsWith('Inversión') && t.currency && t.currency.endsWith('(Activo)')) {
                    const ticker = t.currency.split(' ')[0];
                    t.cat = ticker;
                    t.currency = 'Unidades';
                    migrated = true;
                }
                if (!t.desc || t.desc === 'undefined' || String(t.desc).startsWith('undefined')) {
                    t.desc = `Saldo Inicial ${t.cat || ''}`.trim();
                    migrated = true;
                }
            });
        }

        // Migration: Ensure investment objects store initialQty directly
        if (db.investments) {
            db.investments.forEach(inv => {
                if (inv.initialQty === undefined) {
                    const startInvTrans = db.transactions ? db.transactions.find(t => t.type === 'Inversión (Depósito)' && t.cat === inv.ticker && t.acc === inv.accName && (t.note === 'Saldo Inicial de Activo' || String(t.desc).startsWith('Saldo Inicial'))) : null;
                    inv.initialQty = startInvTrans ? Number(startInvTrans.amount) || 0 : 0;
                    migrated = true;
                }
            });
        }

        // Migration: Remove credit cards from accounts list (now resolved dynamically)
        if (db.accounts && db.debts) {
            const creditCardNames = db.debts
                .filter(d => d.type === 'Tarjeta de Crédito')
                .map(d => d.name);
            
            const originalLength = db.accounts.length;
            db.accounts = db.accounts.filter(acc => !creditCardNames.includes(acc.name));
            
            if (db.accounts.length !== originalLength) {
                migrated = true;
            }
        }

        if (!('lastUpdated' in db)) {
            db.lastUpdated = Date.now();
            migrated = true;
        }

        if (migrated) {
            saveDatabase(false); // save without creating a snapshot
        }
    } else {
        // Initialize with completely clean state (no preset or sample data)
        db = {
            accounts: [],
            categories: {
                expense: ['Vivienda', 'Alimentación', 'Transporte', 'Salud', 'Educación', 'Entretenimiento', 'Servicios Públicos', 'Suscripciones', 'Otros'],
                income: ['Salario', 'Freelance', 'Dividendos', 'Rentas', 'Regalos', 'Otros']
            },
            investments: [],
            transactions: [],
            debts: [],
            budgets: {},
            userPreferences: {
                primaryCurrency: 'COP',
                favoriteCurrencies: ['COP', 'USD', 'EUR', 'MXN', 'CLP'],
                googleSyncEnabled: false
            }
        };
        saveDatabase();
    }
}

function saveDatabase(isSnapshot = true, updateTimestamp = true) {
    if (updateTimestamp) {
        db.lastUpdated = Date.now();
    }
    localStorage.setItem('control_finanzas_db', JSON.stringify(db));
    
    if (isSnapshot) {
        createLocalSnapshot();
    }
    
    // Auto sync with Google Drive if connected and enabled
    if (db.userPreferences && db.userPreferences.googleSyncEnabled && googleAccessToken) {
        uploadDatabaseToGoogleDriveSilently();
    }
}

function createLocalSnapshot() {
    try {
        let snapshots = JSON.parse(localStorage.getItem('control_finanzas_db_snapshots')) || [];
        // Add current state at the beginning
        snapshots.unshift({
            timestamp: Date.now(),
            db: db
        });
        
        // Limit to 5 snapshots
        if (snapshots.length > 5) {
            snapshots = snapshots.slice(0, 5);
        }
        
        localStorage.setItem('control_finanzas_db_snapshots', JSON.stringify(snapshots));
        
        // Re-render the snapshots list if the config tab is active
        const configPanel = document.getElementById('tab-config');
        if (configPanel && configPanel.classList.contains('active')) {
            renderConfigPanel();
        }
    } catch (e) {
        console.error("Could not write database snapshot:", e);
    }
}

// GOOGLE DRIVE CLOUD SYNC ENGINE

function gapiInit() {
    gapi.client.init({}).then(function () {
        gapiInited = true;
        checkGoogleSyncOnLoad();
    });
}

function gisInit() {
    tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope: 'https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/userinfo.profile',
        callback: (resp) => {
            if (resp.error !== undefined) {
                showToast("⚠️ Conexión con Google cancelada o con error.", "warning");
                setSyncStatus('disconnected');
                throw (resp);
            }
            if (loginTimeout) clearTimeout(loginTimeout);
            googleAccessToken = resp.access_token;
            
            // Cache token in localStorage to persist session across tabs
            localStorage.setItem('google_access_token', googleAccessToken);
            localStorage.setItem('google_token_expiry', String(Date.now() + (resp.expires_in * 1000)));
            
            // Save state
            if (!db.userPreferences) db.userPreferences = {};
            db.userPreferences.googleSyncEnabled = true;
            saveDatabase(false, false);
            
            setSyncStatus('connected');
            fetchGoogleUserProfile();
            syncWithGoogleDrive();
            startGoogleDriveSyncPolling();
        },
    });
    gisInited = true;
    checkGoogleSyncOnLoad();
}

function checkGoogleSyncOnLoad() {
    if (gapiInited && gisInited) {
        if (db.userPreferences && db.userPreferences.googleSyncEnabled) {
            const savedToken = localStorage.getItem('google_access_token');
            const expiry = Number(localStorage.getItem('google_token_expiry')) || 0;
            
            if (savedToken && Date.now() < expiry - 60000) { // Valid for at least 1 min
                googleAccessToken = savedToken;
                setSyncStatus('connected');
                fetchGoogleUserProfile();
                syncWithGoogleDrive();
                startGoogleDriveSyncPolling();
            } else {
                // Prevent popups on page load, wait for manual click or connect
                setSyncStatus('disconnected');
                console.log("Cached Google token expired or not found. Silent page-load popup prevented.");
            }
        }
    }
}

// Load Google SDKs
window.addEventListener('load', () => {
    // Check if libraries are loaded before initializing
    const checkGapis = setInterval(() => {
        if (typeof gapi !== 'undefined' && typeof google !== 'undefined') {
            clearInterval(checkGapis);
            gapi.load('client', gapiInit);
            gisInit();
        }
    }, 100);
});

async function fetchGoogleUserProfile() {
    if (!googleAccessToken) return;
    try {
        const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { 'Authorization': `Bearer ${googleAccessToken}` }
        });
        const data = await res.json();
        if (data) {
            googleUserEmail = data.email;
            googleUserName = data.name;
            googleUserPicture = data.picture;
            updateGoogleUserUI();
        }
    } catch (e) {
        console.warn("Could not fetch user profile info from Google.", e);
    }
}

function updateGoogleUserUI() {
    const nameEl = document.querySelector('.user-name-nav');
    const headerText = document.getElementById('user-status-nav-text');
    const avatarEl = document.querySelector('.user-avatar-nav');
    
    if (nameEl) nameEl.innerText = googleUserName || 'Usuario';
    if (headerText) headerText.innerText = 'Sincronizado';
    if (avatarEl) {
        if (googleUserPicture) {
            avatarEl.style.backgroundImage = `url('${googleUserPicture}')`;
            avatarEl.innerText = '';
        } else {
            avatarEl.style.backgroundImage = 'none';
            avatarEl.innerText = (googleUserName || 'U').slice(0, 2).toUpperCase();
        }
    }
    
    const statusText = document.getElementById('sync-status-text');
    if (statusText) statusText.innerText = `Conectado como ${googleUserEmail || 'Google Drive'}`;
    
    const connectBtn = document.getElementById('btn-connect-google');
    const disconnectBtn = document.getElementById('btn-disconnect-google');
    const syncBtn = document.getElementById('btn-sync-now');
    
    if (connectBtn) connectBtn.style.display = 'none';
    if (disconnectBtn) disconnectBtn.style.display = 'block';
    if (syncBtn) syncBtn.style.display = 'block';
    
    setSyncStatus('connected');
}

function connectGoogleDrive() {
    if (!tokenClient) {
        showToast("⚠️ Servicio de Google aún no cargado. Inténtalo de nuevo.", "warning");
        return;
    }
    setSyncStatus('syncing');
    
    // Clear any previous timeout
    if (loginTimeout) clearTimeout(loginTimeout);
    
    // Set 45 seconds safety timeout to recover from popup close
    loginTimeout = setTimeout(() => {
        if (googleAccessToken === null) {
            console.warn("Google authentication timed out or popup was closed.");
            setSyncStatus('disconnected');
        }
    }, 45000);
    
    tokenClient.requestAccessToken({ prompt: '' });
}

function disconnectGoogleDrive() {
    if (loginTimeout) clearTimeout(loginTimeout);
    stopGoogleDriveSyncPolling();
    setLastSyncedModifiedTime(null);
    if (googleAccessToken) {
        try {
            google.accounts.oauth2.revoke(googleAccessToken, () => {});
        } catch(e) {}
    }
    googleAccessToken = null;
    googleUserEmail = null;
    googleUserName = null;
    googleUserPicture = null;
    
    // Clear localStorage session cache
    localStorage.removeItem('google_access_token');
    localStorage.removeItem('google_token_expiry');
    
    if (db.userPreferences) {
        db.userPreferences.googleSyncEnabled = false;
        saveDatabase(false, false);
    }
    
    const nameEl = document.querySelector('.user-name-nav');
    const headerText = document.getElementById('user-status-nav-text');
    const avatarEl = document.querySelector('.user-avatar-nav');
    if (nameEl) nameEl.innerText = 'Invitado';
    if (headerText) headerText.innerText = 'Sesión Local';
    if (avatarEl) {
        avatarEl.style.backgroundImage = 'none';
        avatarEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width: 16px; height: 16px; display: block;"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>`;
    }
    
    const statusText = document.getElementById('sync-status-text');
    if (statusText) statusText.innerText = 'Desconectado';
    
    const connectBtn = document.getElementById('btn-connect-google');
    const disconnectBtn = document.getElementById('btn-disconnect-google');
    const syncBtn = document.getElementById('btn-sync-now');
    
    if (connectBtn) connectBtn.style.display = 'block';
    if (disconnectBtn) disconnectBtn.style.display = 'none';
    if (syncBtn) syncBtn.style.display = 'none';
    
    setSyncStatus('disconnected');
    showToast("🔌 Cuenta de Google desconectada de la sincronización.", "info");
}

function toggleUserSessionMenu(event) {
    if (event) event.stopPropagation();
    const popover = document.getElementById('session-popover');
    if (popover) {
        const isHidden = popover.style.display === 'none';
        popover.style.display = isHidden ? 'block' : 'none';
    }
}

// Close popover when clicking anywhere else
document.addEventListener('click', (e) => {
    const popover = document.getElementById('session-popover');
    const trigger = document.getElementById('user-session-nav-btn');
    if (popover && popover.style.display !== 'none') {
        if (!popover.contains(e.target) && !trigger.contains(e.target)) {
            popover.style.display = 'none';
        }
    }
});

function setSyncStatus(status) {
    const dot = document.getElementById('sync-status-dot');
    const headerDot = document.getElementById('header-sync-status-dot');
    const text = document.getElementById('sync-status-text');
    const headerText = document.getElementById('user-status-nav-text');
    
    const connectBtn = document.getElementById('btn-connect-google');
    const disconnectBtn = document.getElementById('btn-disconnect-google');
    const syncBtn = document.getElementById('btn-sync-now');

    if (status === 'connected') {
        if (dot) dot.className = 'sync-status-dot sync-connected';
        if (headerDot) headerDot.className = 'sync-status-dot header-sync-dot sync-connected';
        if (text) text.innerText = googleUserEmail ? `Conectado como ${googleUserEmail}` : 'Conectado';
        if (headerText) headerText.innerText = 'Sincronizado';
        if (connectBtn) connectBtn.style.display = 'none';
        if (disconnectBtn) disconnectBtn.style.display = 'block';
        if (syncBtn) syncBtn.style.display = 'block';
    } else if (status === 'syncing') {
        if (dot) dot.className = 'sync-status-dot syncing';
        if (headerDot) headerDot.className = 'sync-status-dot header-sync-dot syncing';
        if (text) text.innerText = 'Sincronizando...';
        if (headerText) headerText.innerText = 'Sincronizando...';
        if (connectBtn) connectBtn.style.display = 'none';
        if (disconnectBtn) disconnectBtn.style.display = 'block';
        if (syncBtn) syncBtn.style.display = 'block';
    } else if (status === 'pending') {
        if (dot) dot.className = 'sync-status-dot sync-pending';
        if (headerDot) headerDot.className = 'sync-status-dot header-sync-dot sync-pending';
        if (text) text.innerText = 'Actualización disponible 🔄';
        if (headerText) headerText.innerText = 'Actualización 🔄';
        if (connectBtn) connectBtn.style.display = 'none';
        if (disconnectBtn) disconnectBtn.style.display = 'block';
        if (syncBtn) syncBtn.style.display = 'block';
    } else {
        if (dot) dot.className = 'sync-status-dot';
        if (headerDot) headerDot.className = 'sync-status-dot header-sync-dot';
        if (text) text.innerText = 'Desconectado';
        if (headerText) headerText.innerText = 'Sesión Local';
        if (connectBtn) connectBtn.style.display = 'block';
        if (disconnectBtn) disconnectBtn.style.display = 'none';
        if (syncBtn) syncBtn.style.display = 'none';
    }
}

let lastSyncedModifiedTime = localStorage.getItem('google_last_synced_modified_time') || null;

function setLastSyncedModifiedTime(time) {
    lastSyncedModifiedTime = time;
    if (time) {
        localStorage.setItem('google_last_synced_modified_time', time);
    } else {
        localStorage.removeItem('google_last_synced_modified_time');
    }
}

async function findDbFileOnDrive() {
    const response = await fetch(
        'https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=name=%27control_finanzas_db.json%27&fields=files(id,modifiedTime)',
        { headers: { 'Authorization': `Bearer ${googleAccessToken}` } }
    );
    if (!response.ok) {
        throw new Error(`Google API find files failed: status ${response.status}`);
    }
    const data = await response.json();
    if (data && data.files && data.files.length > 0) {
        return data.files[0]; // Returns { id: "...", modifiedTime: "..." }
    }
    return null;
}

async function downloadDbFileFromDrive(fileId) {
    const response = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
        { headers: { 'Authorization': `Bearer ${googleAccessToken}` } }
    );
    if (!response.ok) {
        throw new Error(`Google API download failed: status ${response.status}`);
    }
    return await response.json();
}

async function uploadDbFileToDrive(fileId) {
    const url = fileId
        ? `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=id,modifiedTime`
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime';
        
    let body;
    let headers = { 'Authorization': `Bearer ${googleAccessToken}` };
    
    if (fileId) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(db);
    } else {
        const metadata = {
            name: 'control_finanzas_db.json',
            parents: ['appDataFolder']
        };
        const boundary = 'foo_bar_boundary';
        headers['Content-Type'] = `multipart/related; boundary=${boundary}`;
        
        body = [
            `\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}`,
            `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(db)}`,
            `\r\n--${boundary}--`
        ].join('');
    }
    
    const response = await fetch(url, {
        method: fileId ? 'PATCH' : 'POST',
        headers: headers,
        body: body
    });
    if (!response.ok) {
        throw new Error(`Google API upload failed: status ${response.status}`);
    }
    return await response.json();
}

function refreshAllAppPanels() {
    calculateAndRenderDashboard();
    
    // Check which tab is active and render accordingly
    const activeTab = document.querySelector('.tab-btn.active');
    const activeTabId = activeTab ? activeTab.getAttribute('data-tab') : 'dashboard';
    
    populateDropdowns();
    renderTransactionsList();
    renderCreditsPanel();
    renderBudgetReport();
    renderConfigPanel();
    updateTRMDisplay();
}

async function syncWithGoogleDrive() {
    if (!googleAccessToken || isSyncingInProgress) return;
    isSyncingInProgress = true;
    setSyncStatus('syncing');
    try {
        const fileObj = await findDbFileOnDrive();
        if (fileObj) {
            const fileId = fileObj.id;
            const cloudModifiedTime = fileObj.modifiedTime;
            const cloudDb = await downloadDbFileFromDrive(fileId);
            const localLastUpdated = db.lastUpdated || 0;
            const cloudLastUpdated = cloudDb.lastUpdated || 0;
            
            const isLocalHasData = (db.transactions && db.transactions.length > 0) || (db.accounts && db.accounts.length > 0);
            const isCloudHasData = (cloudDb.transactions && cloudDb.transactions.length > 0) || (cloudDb.accounts && cloudDb.accounts.length > 0);
            
            if (!isLocalHasData && isCloudHasData) {
                // Local is clean, Cloud has data -> Pull from Cloud
                db = cloudDb;
                localStorage.setItem('control_finanzas_db', JSON.stringify(db));
                setLastSyncedModifiedTime(cloudModifiedTime);
                refreshAllAppPanels();
                showToast("📥 Datos sincronizados desde Google Drive.", "success");
            } else if (isLocalHasData && !isCloudHasData) {
                // Local has data, Cloud is clean -> Push Local data to Cloud
                const uploadRes = await uploadDbFileToDrive(fileId);
                if (uploadRes && uploadRes.modifiedTime) {
                    setLastSyncedModifiedTime(uploadRes.modifiedTime);
                }
                showToast("📤 Datos locales respaldados en Google Drive.", "success");
            } else if (cloudLastUpdated > localLastUpdated) {
                // Both have data, Cloud is newer -> Pull from Cloud
                db = cloudDb;
                localStorage.setItem('control_finanzas_db', JSON.stringify(db));
                setLastSyncedModifiedTime(cloudModifiedTime);
                refreshAllAppPanels();
                showToast("📥 Datos sincronizados desde Google Drive.", "success");
            } else if (localLastUpdated > cloudLastUpdated) {
                // Both have data, Local is newer -> Push to Cloud
                const uploadRes = await uploadDbFileToDrive(fileId);
                if (uploadRes && uploadRes.modifiedTime) {
                    setLastSyncedModifiedTime(uploadRes.modifiedTime);
                }
                showToast("📤 Datos respaldados en Google Drive.", "success");
            } else {
                setLastSyncedModifiedTime(cloudModifiedTime);
                console.log("Databases are fully in sync.");
            }
        } else {
            const uploadRes = await uploadDbFileToDrive(null);
            if (uploadRes && uploadRes.modifiedTime) {
                setLastSyncedModifiedTime(uploadRes.modifiedTime);
            }
            showToast("📤 Datos respaldados por primera vez en Google Drive.", "success");
        }
        setSyncStatus('connected');
    } catch (e) {
        console.error("Error during Google Drive sync:", e);
        showToast("⚠️ Falló la sincronización con Google Drive.", "warning");
        setSyncStatus('connected');
    } finally {
        isSyncingInProgress = false;
    }
}

function manualSyncGoogleDrive() {
    syncWithGoogleDrive();
}

// Start background sync monitoring (tab visibility focus sync + lightweight 60s polling)
function startGoogleDriveSyncPolling() {
    if (googleDrivePollingInterval) clearInterval(googleDrivePollingInterval);
    
    // Check immediately upon tab focus / visibility change
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    
    // Set 60 seconds interval
    googleDrivePollingInterval = setInterval(() => {
        if (document.visibilityState === 'visible') {
            checkCloudFileMetadata(false); // background polling only alerts, doesn't auto-sync
        }
    }, 60000);
}

function stopGoogleDriveSyncPolling() {
    if (googleDrivePollingInterval) {
        clearInterval(googleDrivePollingInterval);
        googleDrivePollingInterval = null;
    }
    document.removeEventListener('visibilitychange', handleVisibilityChange);
}

async function handleVisibilityChange() {
    if (document.visibilityState === 'visible' && googleAccessToken) {
        console.log("Tab became visible. Checking for cloud updates...");
        await checkCloudFileMetadata(true); // auto-sync on focus regain if cloud has changes
    }
}

async function checkCloudFileMetadata(autoSyncIfNewer = false) {
    if (!googleAccessToken || isSyncingInProgress) return;
    
    try {
        const fileObj = await findDbFileOnDrive();
        if (fileObj) {
            const cloudModifiedTime = fileObj.modifiedTime;
            
            if (cloudModifiedTime && cloudModifiedTime !== lastSyncedModifiedTime) {
                console.log(`Cloud file is newer: ${cloudModifiedTime} (local sync time: ${lastSyncedModifiedTime})`);
                
                if (autoSyncIfNewer) {
                    console.log("Auto-syncing cloud database on tab focus...");
                    await syncWithGoogleDrive();
                } else {
                    // Update to orange status dot alerting that changes are available
                    setSyncStatus('pending');
                }
            } else {
                // If they were pending but it's now in sync, reset to connected green
                const dot = document.getElementById('sync-status-dot');
                if (dot && dot.classList.contains('sync-pending')) {
                    setSyncStatus('connected');
                }
            }
        }
    } catch (e) {
        console.warn("Error checking cloud metadata:", e);
    }
}

let debounceSyncTimeout = null;

async function uploadDatabaseToGoogleDriveSilently() {
    if (!googleAccessToken) return;
    
    if (debounceSyncTimeout) clearTimeout(debounceSyncTimeout);
    
    debounceSyncTimeout = setTimeout(async () => {
        setSyncStatus('syncing');
        try {
            const fileObj = await findDbFileOnDrive();
            const fileId = fileObj ? fileObj.id : null;
            const uploadRes = await uploadDbFileToDrive(fileId);
            if (uploadRes && uploadRes.modifiedTime) {
                setLastSyncedModifiedTime(uploadRes.modifiedTime);
            }
            console.log("Database successfully synced to Google Drive in background.");
            setSyncStatus('connected');
        } catch (e) {
            console.warn("Background Google Drive upload failed:", e);
            setSyncStatus('disconnected');
            showToast("⚠️ Falló el respaldo automático en Google Drive.", "warning");
        }
    }, 1500); // 1.5 seconds debounce
}

function restoreLocalSnapshot(timestamp) {
    if (confirm("¿Estás seguro de restaurar este punto de restauración? Perderás los cambios no guardados después de esta copia.")) {
        const snapshots = JSON.parse(localStorage.getItem('control_finanzas_db_snapshots')) || [];
        const snapshot = snapshots.find(s => s.timestamp === Number(timestamp));
        if (snapshot && snapshot.db) {
            db = snapshot.db;
            saveDatabase(false); // save without creating a new snapshot
            initApp();
            showToast("✅ Punto de restauración restaurado correctamente.", "info");
        } else {
            showToast("❌ No se encontró el punto de restauración.", "warning");
        }
    }
}

function deleteLocalSnapshot(timestamp) {
    if (confirm("¿Eliminar este punto de restauración?")) {
        let snapshots = JSON.parse(localStorage.getItem('control_finanzas_db_snapshots')) || [];
        snapshots = snapshots.filter(s => s.timestamp !== Number(timestamp));
        localStorage.setItem('control_finanzas_db_snapshots', JSON.stringify(snapshots));
        renderConfigPanel();
        showToast("🗑️ Punto de restauración eliminado.", "info");
    }
}

// 2. EXTERNAL APIs (TRM & CRYPTO)
function updateTRMDisplay() {
    const primaryCurrency = db.userPreferences.primaryCurrency || 'COP';
    const rate = apiRates[primaryCurrency] || 1;
    
    let formattedRate = '';
    if (primaryCurrency === 'COP') {
        formattedRate = `$${Math.round(rate).toLocaleString('es-CO')} COP`;
    } else {
        formattedRate = `$${rate.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} ${primaryCurrency}`;
    }
    
    const trmEl = document.getElementById('trm-display');
    if (trmEl) {
        trmEl.innerText = `TRM: ${formattedRate}`;
    }
}

async function fetchRates() {
    try {
        // Fetch Real-time exchange rate COP/USD
        const fxRes = await fetch('https://open.er-api.com/v6/latest/USD');
        const fxData = await fxRes.json();
        if (fxData && fxData.rates) {
            apiRates = fxData.rates;
            if (fxData.rates.COP) {
                trmRate = Math.round(fxData.rates.COP);
            }
            updateTRMDisplay();
        }
    } catch (e) {
        console.warn("Could not fetch real-time exchange rates. Fallback to 4000 COP.", e);
        updateTRMDisplay();
    }

    try {
        // Fetch Real-time Bitcoin/Ethereum valuations from CoinGecko
        const cryptoRes = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=usd');
        const cryptoData = await cryptoRes.json();
        if (cryptoData) {
            if (cryptoData.bitcoin && cryptoData.bitcoin.usd) cryptoPrices.btc = cryptoData.bitcoin.usd;
            if (cryptoData.ethereum && cryptoData.ethereum.usd) cryptoPrices.eth = cryptoData.ethereum.usd;
        }
    } catch (e) {
        console.warn("Could not fetch cryptocurrency rates. Using local fallbacks.", e);
    }
}

// 3. UI TAB CONTROL
function switchTab(tabId) {
    document.querySelectorAll('.view-panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    
    document.getElementById(`tab-${tabId}`).classList.add('active');
    
    // Highlight correct button
    document.querySelectorAll('.tab-btn').forEach(btn => {
        if (btn.getAttribute('data-tab') === tabId) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });

    // Close mobile menu dropdown if open
    const nav = document.querySelector('.tab-navigation');
    if (nav) {
        nav.classList.remove('show');
    }
    
    // Refresh calculations and UI depending on active tab
    if (tabId === 'dashboard') {
        calculateAndRenderDashboard();
    } else if (tabId === 'transactions') {
        populateDropdowns();
        renderTransactionsList();
    } else if (tabId === 'credits') {
        renderCreditsPanel();
    } else if (tabId === 'budget') {
        populateBudgetDropdowns();
        renderBudgetReport();
    } else if (tabId === 'config') {
        renderConfigPanel();
    }
}

function toggleMenu() {
    const nav = document.querySelector('.tab-navigation');
    if (nav) {
        nav.classList.toggle('show');
    }
}

// 4. FINANCIAL ENGINE & CALCULATIONS
function getAccountBalances() {
    let balances = {};
    
    // Init with 0 cash balance for normal accounts
    db.accounts.forEach(acc => {
        balances[acc.name] = {
            currency: acc.currency,
            starting: 0,
            current: 0
        };
    });

    // Init with 0 cash balance for credit cards from debts list
    if (db.debts) {
        db.debts.forEach(d => {
            if (d.type === 'Tarjeta de Crédito') {
                balances[d.name] = {
                    currency: d.currency,
                    starting: 0,
                    current: 0
                };
            }
        });
    }

    // Process transactions sequentially
    db.transactions.forEach(t => {
        const amtOriginal = Number(t.amount);

        // Account Balance Adjustments
        if (balances[t.acc]) {
            // Exclude initial asset holdings from deducting liquid cash balance
            if (t.note === 'Saldo Inicial de Activo') {
                // Initial asset units do not deduct liquid cash
            } else {
                let amtVal = 0;
                // If the transaction is an investment logged in Unidades, calculate cost based on asset's price
                if (t.type && t.type.startsWith('Inversión') && t.currency === 'Unidades') {
                    const ticker = t.cat;
                    const asset = db.investments.find(inv => inv.ticker === ticker && inv.accName === t.acc);
                    const priceCurr = asset ? (asset.currency || 'USD') : 'USD';
                    let priceUSD = 0;
                    if (ticker === 'BTC' && cryptoPrices.btc) {
                        priceUSD = cryptoPrices.btc;
                    } else if (ticker === 'ETH' && cryptoPrices.eth) {
                        priceUSD = cryptoPrices.eth;
                    } else {
                        const rawPrice = t.price || (asset ? asset.unitPrice : 0);
                        priceUSD = (priceCurr === 'USD' || priceCurr === 'Unidades') ? rawPrice : convertCurrency(rawPrice, priceCurr, 'USD');
                    }
                    // Cost in account's currency
                    amtVal = convertCurrency(amtOriginal * priceUSD, 'USD', balances[t.acc].currency);
                } else {
                    amtVal = convertCurrency(amtOriginal, t.currency, balances[t.acc].currency);
                }

                if (t.type === 'Saldo Inicial' || t.type.startsWith('Ingreso') || t.type === 'Inversión (Retiro)') {
                    balances[t.acc].current += amtVal;
                } else {
                    // Gasto*, Inversión (Depósito), Crédito (Pago), Transferencia
                    balances[t.acc].current -= amtVal;
                }
            }
        }

        // Destination Account (Where money arrives)
        // Used in internal transfers where category is the destination account name
        if (t.type === 'Transferencia' && balances[t.cat]) {
            const amtToAdd = convertCurrency(amtOriginal, t.currency, balances[t.cat].currency);
            balances[t.cat].current += amtToAdd;
        }
    });

    // Override credit card balance based on debts formula:
    // Saldo = Consumos - Pagos
    db.debts.forEach(d => {
        if (d.type === 'Tarjeta de Crédito') {
            // Consumos on card
            const consumos = db.transactions
                .filter(t => t.acc === d.name && (t.type === 'Gasto Variable' || t.type === 'Gasto Fijo'))
                .reduce((acc, curr) => acc + convertCurrency(Number(curr.amount), curr.currency, d.currency), 0);
                
            // Pagos on card (Credit Payment where category is Card Name)
            const pagos = db.transactions
                .filter(t => t.cat === d.name && t.type === 'Crédito (Pago)')
                .reduce((acc, curr) => acc + convertCurrency(Number(curr.amount), curr.currency, d.currency), 0);

            const initialDebt = Number(d.initialDebt || 0);
            const outstandingDebt = initialDebt + consumos - pagos;
            if (balances[d.name]) {
                balances[d.name].current = -outstandingDebt; // Display as negative balance representing liability
            }
        }
    });

    return balances;
}

function getLoanBalances() {
    let loanBalances = {};
    db.debts.forEach(d => {
        if (d.type === 'Préstamo con Interés') {
            // Count cuotas pagadas (Number of payments made)
            const cuotasPagadas = db.transactions.filter(t => t.cat === d.name && t.type === 'Crédito (Pago)').length;
            const r = (Number(d.rate) / 100) / 12; // Monthly rate
            const pv = Number(d.limit); // Principal initial
            const pmt = Number(d.installment); // Monthly payment
            const n = cuotasPagadas;

            let remaining = 0;
            if (r === 0) {
                remaining = Math.max(0, pv - (pmt * n));
            } else {
                remaining = Math.max(0, pv * Math.pow(1 + r, n) - pmt * ((Math.pow(1 + r, n) - 1) / r));
            }

            loanBalances[d.name] = {
                currency: d.currency,
                limit: pv,
                remaining: remaining,
                cuotasPagadas: cuotasPagadas
            };

            // Update status in db if paid off
            d.status = remaining === 0 ? 'Pagado' : 'Activo';
        }
    });
    return loanBalances;
}

let assetMarketPrices = {
    'BTC': 65000,
    'ETH': 3400,
    'AAPL': 220,
    'ECOPETROL': 2500,
    'SPY': 540,
    'TSLA': 250,
    'NVDA': 120,
    'MSFT': 440,
    'AMZN': 185,
    'GOOGL': 175
};

function getAssetMarketPriceUSD(ticker) {
    if (!ticker) return 100;
    const t = ticker.toUpperCase().trim();
    if (t === 'BTC' && cryptoPrices.btc) return cryptoPrices.btc;
    if (t === 'ETH' && cryptoPrices.eth) return cryptoPrices.eth;
    if (assetMarketPrices[t]) {
        if (t === 'ECOPETROL') {
            return convertCurrency(2500, 'COP', 'USD');
        }
        return assetMarketPrices[t];
    }
    return 100; // Fallback market benchmark price
}

function getInvestmentsData() {
    let list = [];
    if (!db.investments) return list;
    db.investments.forEach(inv => {
        let qty = Number(inv.initialQty || 0);
        let deposits = 0;
        let withdrawals = 0;

        const unitPriceUSD = getAssetMarketPriceUSD(inv.ticker);

        // Calculate initial cost of starting units if inv.initialQty > 0
        if (qty > 0) {
            deposits += convertCurrency(qty * unitPriceUSD, 'USD', 'COP');
        }

        db.transactions.forEach(t => {
            if (t.acc === inv.accName && t.cat === inv.ticker) {
                // If starting balance transaction for asset exists and we already initialized qty from inv.initialQty, skip to prevent double counting
                if ((t.note === 'Saldo Inicial de Activo' || String(t.desc).startsWith('Saldo Inicial')) && Number(inv.initialQty) > 0) {
                    return;
                }

                const amt = Number(t.amount);
                let tQty = 0;
                let tCostCOP = 0;

                if (t.currency === 'Unidades') {
                    tQty = amt;
                    tCostCOP = convertCurrency(amt * unitPriceUSD, 'USD', 'COP');
                } else {
                    // Standard cash purchase: amount is in a standard currency
                    const costUSD = convertCurrency(amt, t.currency, 'USD');
                    tQty = unitPriceUSD > 0 ? (costUSD / unitPriceUSD) : 0;
                    tCostCOP = convertCurrency(amt, t.currency, 'COP');
                }

                if (t.type === 'Inversión (Depósito)') {
                    qty += tQty;
                    deposits += tCostCOP;
                } else if (t.type === 'Inversión (Retiro)') {
                    qty -= tQty;
                    withdrawals += tCostCOP;
                }
            }
        });

        const netBalance = deposits - withdrawals;
        const liveValuation = convertCurrency(qty * unitPriceUSD, 'USD', 'COP');
        const yieldVal = liveValuation - netBalance;
        const roi = netBalance === 0 ? 0 : (yieldVal / netBalance) * 100;

        const isCOPAsset = inv.ticker.toUpperCase() === 'ECOPETROL';

        list.push({
            ticker: inv.ticker,
            accName: inv.accName,
            qty: qty,
            initialQty: inv.initialQty || 0,
            unitPrice: isCOPAsset ? 2500 : unitPriceUSD,
            currency: isCOPAsset ? 'COP' : 'USD',
            netBalance: netBalance,
            currentValue: liveValuation,
            yieldVal: yieldVal,
            roi: roi
        });
    });
    return list;
}

// Helper: parse date to get Spanish month name
function getTransactionMonthAndYear(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    const months = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    return {
        month: months[d.getMonth()],
        year: String(d.getFullYear())
    };
}

// 5. RENDERING CORE VIEW: DASHBOARD
function calculateAndRenderDashboard() {
    const selMonth = document.getElementById('filter-month').value;
    const selYear = document.getElementById('filter-year').value;

    const balances = getAccountBalances();
    const loans = getLoanBalances();
    const investments = getInvestmentsData();
    const primaryCurrency = db.userPreferences.primaryCurrency || 'COP';

    // KPI 1: Efectivo Líquido (Sum of positive cash balances)
    let totalCashPrimary = 0;
    Object.keys(balances).forEach(k => {
        const bal = balances[k];
        if (bal.current > 0) {
            totalCashPrimary += convertCurrency(bal.current, bal.currency, primaryCurrency);
        }
    });

    // KPI 2: Deudas Pendientes
    let totalDebtPrimary = 0;
    // Add loan outstanding balances
    Object.keys(loans).forEach(k => {
        const loan = loans[k];
        totalDebtPrimary += convertCurrency(loan.remaining, loan.currency, primaryCurrency);
    });
    // Add credit cards balances (negative cash balance)
    Object.keys(balances).forEach(k => {
        const bal = balances[k];
        if (bal.current < 0) {
            totalDebtPrimary += convertCurrency(Math.abs(bal.current), bal.currency, primaryCurrency);
        }
    });

    // KPI 3: Patrimonio Neto
    let totalInvestmentsPrimary = investments.reduce((acc, curr) => acc + convertCurrency(curr.currentValue, 'COP', primaryCurrency), 0);
    let netWorthPrimary = totalCashPrimary + totalInvestmentsPrimary - totalDebtPrimary;

    // Render KPIs
    const cashText = primaryCurrency === 'COP' ? `$${Math.round(totalCashPrimary).toLocaleString('es-CO')} COP` : `$${totalCashPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}`;
    const debtText = primaryCurrency === 'COP' ? `$${Math.round(totalDebtPrimary).toLocaleString('es-CO')} COP` : `$${totalDebtPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}`;
    const netText = primaryCurrency === 'COP' ? `$${Math.round(netWorthPrimary).toLocaleString('es-CO')} COP` : `$${netWorthPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}`;

    document.getElementById('kpi-cash-cop').innerText = cashText;
    document.getElementById('kpi-debt-cop').innerText = debtText;
    document.getElementById('kpi-net-cop').innerText = netText;

    // Hide the secondary USD labels for a cleaner unified UI
    document.getElementById('kpi-cash-usd').style.display = 'none';
    document.getElementById('kpi-debt-usd').style.display = 'none';
    document.getElementById('kpi-net-usd').style.display = 'none';

    // Render Accounts list
    const accListContainer = document.getElementById('dashboard-accounts-list');
    accListContainer.innerHTML = '';
    
    // Set Account table headers dynamically
    const thAccOriginal = document.getElementById('th-acc-original');
    const thAccEquivalent = document.getElementById('th-acc-equivalent');
    if (thAccOriginal) thAccOriginal.innerText = `Saldo Original`;
    if (thAccEquivalent) thAccEquivalent.innerText = `Saldo (${primaryCurrency})`;

    Object.keys(balances).forEach(name => {
        const item = balances[name];
        const assetsValCOP = investments
            .filter(inv => inv.accName === name)
            .reduce((acc, inv) => acc + inv.currentValue, 0);

        const assetsValOriginal = convertCurrency(assetsValCOP, 'COP', item.currency);
        const totalOriginal = item.current + assetsValOriginal;

        const cashValPrimary = convertCurrency(item.current, item.currency, primaryCurrency);
        const assetsValPrimary = convertCurrency(assetsValCOP, 'COP', primaryCurrency);
        const totalPrimary = cashValPrimary + assetsValPrimary;

        const pct = totalCashPrimary === 0 || cashValPrimary <= 0 ? '0.0%' : ((cashValPrimary / totalCashPrimary) * 100).toFixed(1) + '%';
        
        const row = document.createElement('tr');
        row.innerHTML = `
            <td><strong>${name}</strong></td>
            <td class="text-right ${totalOriginal < 0 ? 'amount-negative' : ''}">
                <strong>${item.currency === 'COP' ? '$' + Math.round(totalOriginal).toLocaleString('es-CO') : '$' + totalOriginal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${item.currency}</strong>
                ${assetsValOriginal > 0 ? `<br><span style="font-size:10px; color:var(--text-secondary);">Efec: ${item.currency === 'COP' ? '$' + Math.round(item.current).toLocaleString('es-CO') : '$' + item.current.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${item.currency}<br>Activ: ${item.currency === 'COP' ? '$' + Math.round(assetsValOriginal).toLocaleString('es-CO') : '$' + assetsValOriginal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${item.currency}</span>` : ''}
            </td>
            <td class="text-right ${totalPrimary < 0 ? 'amount-negative' : ''}">
                <strong>${primaryCurrency === 'COP' ? '$' + Math.round(totalPrimary).toLocaleString('es-CO') : '$' + totalPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}</strong>
                ${assetsValPrimary > 0 ? `<br><span style="font-size:10px; color:var(--text-secondary);">Efec: ${primaryCurrency === 'COP' ? '$' + Math.round(cashValPrimary).toLocaleString('es-CO') : '$' + cashValPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}<br>Activ: ${primaryCurrency === 'COP' ? '$' + Math.round(assetsValPrimary).toLocaleString('es-CO') : '$' + assetsValPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}</span>` : ''}
            </td>
            <td class="text-right">${totalOriginal < 0 ? 'Deuda' : pct}</td>
        `;
        accListContainer.appendChild(row);
    });

    // Render Investments Table
    const invListContainer = document.getElementById('dashboard-investments-list');
    invListContainer.innerHTML = '';
    
    // Set investment table headers dynamically
    const thInvCost = document.getElementById('th-inv-cost');
    const thInvVal = document.getElementById('th-inv-val');
    const thInvYield = document.getElementById('th-inv-yield');
    if (thInvCost) thInvCost.innerText = `Total Invertido (${primaryCurrency})`;
    if (thInvVal) thInvVal.innerText = `Valor actual (${primaryCurrency})`;
    if (thInvYield) thInvYield.innerText = `Rendimiento (${primaryCurrency})`;

    investments.forEach(inv => {
        const costPrimary = convertCurrency(inv.netBalance, 'COP', primaryCurrency);
        const valPrimary = convertCurrency(inv.currentValue, 'COP', primaryCurrency);
        const yieldPrimary = convertCurrency(inv.yieldVal, 'COP', primaryCurrency);
        const displayLabel = `${inv.ticker} (${inv.accName})`;
        
        const priceFmt = inv.currency === 'COP' 
            ? `$${Math.round(inv.unitPrice).toLocaleString('es-CO')} COP` 
            : `$${inv.unitPrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
            
        const subtitleText = `Precio Mercado: ${priceFmt}`;

        const row = document.createElement('tr');
        row.innerHTML = `
            <td>
                <strong>${displayLabel}</strong><br>
                <span style="font-size:11px; color:var(--text-secondary);">${subtitleText}</span>
            </td>
            <td class="text-right">${inv.qty.toLocaleString()} u.</td>
            <td class="text-right">
                ${primaryCurrency === 'COP' ? '$' + Math.round(costPrimary).toLocaleString('es-CO') : '$' + costPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}
            </td>
            <td class="text-right">
                ${primaryCurrency === 'COP' ? '$' + Math.round(valPrimary).toLocaleString('es-CO') : '$' + valPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}
            </td>
            <td class="text-right ${yieldPrimary < 0 ? 'amount-negative' : 'amount-positive'}">
                ${primaryCurrency === 'COP' ? '$' + Math.round(yieldPrimary).toLocaleString('es-CO') : '$' + yieldPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}
            </td>
            <td class="text-right ${inv.roi < 0 ? 'amount-negative' : 'amount-positive'}">
                ${inv.roi.toFixed(2)}%
            </td>
        `;
        invListContainer.appendChild(row);
    });

    // Render Charts
    renderFlowChart(selMonth, selYear);
    renderPortfolioChart(investments);
}



// Charts Drawing Helpers
function renderFlowChart(selectedMonth, selectedYear) {
    const monthsList = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    
    // Group Income vs Expenses per Month
    let incomesData = Array(12).fill(0);
    let expensesData = Array(12).fill(0);
    const primaryCurrency = db.userPreferences.primaryCurrency || 'COP';

    db.transactions.forEach(t => {
        const dateInfo = getTransactionMonthAndYear(t.date);
        if (dateInfo.year === selectedYear) {
            const mIdx = monthsList.indexOf(dateInfo.month);
            if (mIdx !== -1) {
                const amtPrimary = convertCurrency(Number(t.amount), t.currency, primaryCurrency);
                if (t.type.startsWith('Ingreso')) {
                    incomesData[mIdx] += amtPrimary;
                } else if (t.type.startsWith('Gasto')) {
                    expensesData[mIdx] += amtPrimary;
                }
            }
        }
    });

    const ctx = document.getElementById('flowChart').getContext('2d');
    
    if (charts.flow) charts.flow.destroy();

    charts.flow = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: monthsList,
            datasets: [
                {
                    label: `Ingresos (${primaryCurrency})`,
                    data: incomesData.map(v => Math.round(v)),
                    backgroundColor: '#10b981',
                    borderRadius: 4
                },
                {
                    label: `Gastos (${primaryCurrency})`,
                    data: expensesData.map(v => Math.round(v)),
                    backgroundColor: '#f43f5e',
                    borderRadius: 4
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { labels: { color: '#94a3b8' } }
            },
            scales: {
                x: { grid: { color: 'rgba(255,255,255,0.03)' }, ticks: { color: '#94a3b8' } },
                y: { grid: { color: 'rgba(255,255,255,0.03)' }, ticks: { color: '#94a3b8' } }
            }
        }
    });
}

function renderPortfolioChart(investments) {
    const labels = investments.map(i => `${i.ticker} (${i.accName})`);
    const primaryCurrency = db.userPreferences.primaryCurrency || 'COP';
    const data = investments.map(i => Math.round(convertCurrency(i.currentValue, 'COP', primaryCurrency)));
    
    const ctx = document.getElementById('portfolioChart').getContext('2d');
    
    if (charts.portfolio) charts.portfolio.destroy();

    charts.portfolio = new Chart(ctx, {
        type: 'doughnut',
        data: {
            labels: labels,
            datasets: [{
                data: data,
                backgroundColor: ['#10b981', '#3b82f6', '#f59e0b', '#8b5cf6'],
                borderWidth: 1,
                borderColor: '#1e293b'
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { position: 'bottom', labels: { color: '#94a3b8' } }
            }
        }
    });
}

const ALL_WORLD_CURRENCIES = [
    { code: 'COP', name: 'COP - Peso Colombiano' },
    { code: 'USD', name: 'USD - Dólar Estadounidense' },
    { code: 'EUR', name: 'EUR - Euro' },
    { code: 'MXN', name: 'MXN - Peso Mexicano' },
    { code: 'CLP', name: 'CLP - Peso Chileno' },
    { code: 'ARS', name: 'ARS - Peso Argentino' },
    { code: 'PEN', name: 'PEN - Sol Peruano' },
    { code: 'BRL', name: 'BRL - Real Brasileño' },
    { code: 'GBP', name: 'GBP - Libra Esterlina' },
    { code: 'CAD', name: 'CAD - Dólar Canadiense' },
    { code: 'AUD', name: 'AUD - Dólar Australiano' },
    { code: 'JPY', name: 'JPY - Yen Japonés' },
    { code: 'CHF', name: 'CHF - Franco Suizo' },
    { code: 'CNY', name: 'CNY - Yuan Chino' }
];

function populateCurrencySelect(selectEl, currentVal = null, includeUnidades = false) {
    if (!selectEl) return;
    const favs = (db && db.userPreferences && db.userPreferences.favoriteCurrencies) ? db.userPreferences.favoriteCurrencies : ['COP', 'USD', 'EUR', 'MXN', 'CLP'];
    const prev = currentVal || selectEl.value;
    selectEl.innerHTML = '';
    
    // Header 1: ⭐ Divisas Preferidas
    const hdrFavs = document.createElement('option');
    hdrFavs.disabled = true;
    hdrFavs.innerText = '── ⭐ DIVISAS PREFERIDAS ──';
    hdrFavs.className = 'select-header-option';
    selectEl.appendChild(hdrFavs);

    favs.forEach(c => {
        const item = ALL_WORLD_CURRENCIES.find(x => x.code === c);
        const opt = document.createElement('option');
        opt.value = c;
        opt.innerText = item ? item.name : c;
        selectEl.appendChild(opt);
    });
    
    // Header 2: Otras Divisas
    const otherCurrencies = ALL_WORLD_CURRENCIES.filter(x => !favs.includes(x.code));
    if (otherCurrencies.length > 0) {
        const hdrAll = document.createElement('option');
        hdrAll.disabled = true;
        hdrAll.innerText = '── TODAS LAS DIVISAS ──';
        hdrAll.className = 'select-header-option';
        selectEl.appendChild(hdrAll);

        otherCurrencies.forEach(item => {
            const opt = document.createElement('option');
            opt.value = item.code;
            opt.innerText = item.name;
            selectEl.appendChild(opt);
        });
    }
    
    if (includeUnidades) {
        const opt = document.createElement('option');
        opt.value = 'Unidades';
        opt.innerText = 'Unidades (Activo)';
        selectEl.appendChild(opt);
    }
    
    if (prev && Array.from(selectEl.options).some(o => !o.disabled && o.value === prev)) {
        selectEl.value = prev;
    } else {
        const firstValid = Array.from(selectEl.options).find(o => !o.disabled);
        if (firstValid) selectEl.value = firstValid.value;
    }
}

// 6. TRANSACTIONS MANAGEMENT
function populateDropdowns() {
    // Fill Account/Payment Dropdown (preserve selection)
    const accSelect = document.getElementById('trans-acc');
    const prevAcc = accSelect.value;
    accSelect.innerHTML = '';
    // Bank accounts
    db.accounts.forEach(acc => {
        const opt = document.createElement('option');
        opt.value = acc.name;
        opt.innerText = acc.name;
        accSelect.appendChild(opt);
    });

    // Credit cards (from debts)
    if (db.debts) {
        db.debts.forEach(d => {
            if (d.type === 'Tarjeta de Crédito') {
                const opt = document.createElement('option');
                opt.value = d.name;
                opt.innerText = `${d.name} (TC)`;
                accSelect.appendChild(opt);
            }
        });
    }
    if (prevAcc && Array.from(accSelect.options).some(o => o.value === prevAcc)) {
        accSelect.value = prevAcc;
    }
    
    // Fill Category Dropdown based on transaction type
    onTransactionTypeChange();

    // Fill Currency Dropdown with Favorite Currencies + Full Currency List
    const curSelect = document.getElementById('trans-currency');
    if (curSelect) {
        const type = document.getElementById('trans-type').value;
        const isInvestment = type.startsWith('Inversión');
        populateCurrencySelect(curSelect, curSelect.value, isInvestment);
    }
}

function onTransactionTypeChange() {
    const type = document.getElementById('trans-type').value;
    const catSelect = document.getElementById('trans-cat');
    const labelCat = document.getElementById('lbl-trans-cat');
    
    catSelect.innerHTML = '';
    labelCat.innerText = type === 'Transferencia' ? 'Cuenta de Destino' : 'Categoría';

    if (type.startsWith('Ingreso')) {
        db.categories.income.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c;
            opt.innerText = c;
            catSelect.appendChild(opt);
        });
    } else if (type.startsWith('Inversión')) {
        const selectedAcc = document.getElementById('trans-acc').value;
        const accAssets = db.investments ? db.investments.filter(inv => inv.accName === selectedAcc) : [];
        if (accAssets.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.innerText = '(Añade un activo en Ajustes primero)';
            catSelect.appendChild(opt);
        } else {
            accAssets.forEach(i => {
                const opt = document.createElement('option');
                opt.value = i.ticker;
                opt.innerText = i.ticker;
                catSelect.appendChild(opt);
            });
        }
    } else if (type === 'Crédito (Pago)') {
        db.debts.forEach(d => {
            const opt = document.createElement('option');
            opt.value = d.name;
            opt.innerText = d.name;
            catSelect.appendChild(opt);
        });
    } else if (type === 'Transferencia') {
        db.accounts.forEach(a => {
            const opt = document.createElement('option');
            opt.value = a.name;
            opt.innerText = a.name;
            catSelect.appendChild(opt);
        });
    } else {
        // Gastos
        db.categories.expense.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c;
            opt.innerText = c;
            catSelect.appendChild(opt);
        });
    }
}

function saveTransaction(e) {
    e.preventDefault();
    
    const id = document.getElementById('trans-id').value || String(Date.now());
    const date = document.getElementById('trans-date').value;
    const type = document.getElementById('trans-type').value;
    const cat = document.getElementById('trans-cat').value;
    const acc = document.getElementById('trans-acc').value;
    const desc = document.getElementById('trans-desc').value;
    const currency = document.getElementById('trans-currency').value;
    const amount = Number(document.getElementById('trans-amount').value);

    // Prevent transferring to same account
    if (type === 'Transferencia' && cat === acc) {
        showToast("⚠️ La cuenta de destino no puede ser la misma de origen.", "warning");
        return;
    }

    const tIdx = db.transactions.findIndex(t => t.id === id);
    const newTrans = { id, date, type, cat, desc, currency, amount, acc };
    
    // Lock purchase price for all investment transactions
    if (type.startsWith('Inversión')) {
        const asset = db.investments.find(inv => inv.ticker === cat && inv.accName === acc);
        const priceUSD = (cat === 'BTC' && cryptoPrices.btc) ? cryptoPrices.btc : ((cat === 'ETH' && cryptoPrices.eth) ? cryptoPrices.eth : (asset ? asset.unitPrice : 0));
        
        const existingTrans = tIdx !== -1 ? db.transactions[tIdx] : null;
        newTrans.price = (existingTrans && existingTrans.cat === cat && existingTrans.acc === acc && existingTrans.price) ? existingTrans.price : priceUSD;
    }

    if (tIdx !== -1) {
        db.transactions[tIdx] = newTrans;
    } else {
        db.transactions.push(newTrans);
    }
    
    const savedDate = document.getElementById('trans-date').value;
    saveDatabase();
    document.getElementById('transaction-form').reset();
    document.getElementById('trans-id').value = '';
    if (savedDate) {
        document.getElementById('trans-date').value = savedDate;
    } else {
        document.getElementById('trans-date').value = new Date().toISOString().slice(0, 10);
    }
    populateDropdowns();
    renderTransactionsList();
    
    // Non-blocking toast feedback
    showToast("💾 Transacción guardada correctamente.", "info");
    
    // Check if expense threshold triggers alerts
    if (type.startsWith('Gasto')) {
        checkBudgetAlerts(cat, date);
    }
}

function renderTransactionsList() {
    const tbody = document.getElementById('transactions-log-tbody');
    const searchVal = document.getElementById('search-transactions').value.toLowerCase();
    
    tbody.innerHTML = '';
    
    // Sort transactions reverse-chronologically
    const sorted = [...db.transactions].sort((a,b) => new Date(b.date) - new Date(a.date));
    
    sorted.forEach(t => {
        if (t.type === 'Saldo Inicial') return;
        const displayDesc = t.desc || t.note || (t.type.startsWith('Inversión') ? `Inversión ${t.cat}` : t.cat) || 'Movimiento';
        if (searchVal && !displayDesc.toLowerCase().includes(searchVal)) return;

        const row = document.createElement('tr');
        const sign = t.type.startsWith('Gasto') || t.type === 'Inversión (Depósito)' || t.type === 'Crédito (Pago)' ? '-' : '+';
        const colorClass = sign === '-' ? 'amount-negative' : 'amount-positive';
        
        row.innerHTML = `
            <td>${t.date.split('-').reverse().join('/')}</td>
            <td>
                <strong>${displayDesc}</strong><br>
                <span style="font-size:11px; color:var(--text-secondary);">${t.cat}</span>
            </td>
            <td>
                <span style="font-size:11px; text-transform:uppercase;">${t.type}</span><br>
                <span style="font-size:11px; color:var(--text-secondary);">${t.acc}</span>
            </td>
            <td class="text-right ${colorClass}">
                ${sign} ${t.amount.toLocaleString(t.currency === 'COP' ? 'es-CO' : 'en-US')} ${t.currency}
            </td>
            <td class="text-center">
                <button onclick="editTransaction('${t.id}')" style="background:transparent; border:none; color:var(--color-mint); cursor:pointer; margin-right:8px;">Editar</button>
                <button onclick="deleteTransaction('${t.id}')" style="background:transparent; border:none; color:var(--color-expense); cursor:pointer;">Borrar</button>
            </td>
        `;
        tbody.appendChild(row);
    });
}

function editTransaction(id) {
    const t = db.transactions.find(trans => trans.id === id);
    if (t) {
        document.getElementById('trans-id').value = t.id;
        document.getElementById('trans-date').value = t.date;
        document.getElementById('trans-type').value = t.type;
        populateDropdowns();
        document.getElementById('trans-cat').value = t.cat;
        document.getElementById('trans-acc').value = t.acc;
        document.getElementById('trans-desc').value = t.desc;
        document.getElementById('trans-currency').value = t.currency;
        document.getElementById('trans-amount').value = t.amount;
    }
}

function deleteTransaction(id) {
    if (confirm("¿Estás seguro de que deseas eliminar este registro?")) {
        db.transactions = db.transactions.filter(t => t.id !== id);
        saveDatabase();
        renderTransactionsList();
    }
}

// 7. CREDITS & DEBTS MANAGEMENT
function onDebtTypeChange() {
    const type = document.getElementById('debt-type').value;
    const isLoan = type === 'Préstamo con Interés';
    
    document.getElementById('debt-rate').disabled = false;
    document.getElementById('debt-installment').disabled = !isLoan;
    
    const labelLimit = document.getElementById('lbl-debt-limit');
    labelLimit.innerText = isLoan ? 'Monto Inicial (Capital)' : 'Cupo Límite de Gasto';

    const grpInitial = document.getElementById('grp-debt-initial');
    if (grpInitial) grpInitial.style.display = isLoan ? 'none' : 'block';

    const grpRate = document.getElementById('grp-debt-rate');
    if (grpRate) grpRate.style.display = 'block';

    const grpInstallment = document.getElementById('grp-debt-installment');
    if (grpInstallment) grpInstallment.style.display = isLoan ? 'block' : 'none';
}

function saveDebt(e) {
    e.preventDefault();
    const id = document.getElementById('debt-id').value || String(Date.now());
    const name = document.getElementById('debt-name').value;
    const type = document.getElementById('debt-type').value;
    const currency = document.getElementById('debt-currency').value;
    const limit = Number(document.getElementById('debt-limit').value);
    const initialDebt = Number(document.getElementById('debt-initial')?.value) || 0;
    const rate = Number(document.getElementById('debt-rate').value) || 0;
    const installment = Number(document.getElementById('debt-installment').value) || 0;

    const dIdx = db.debts.findIndex(d => d.id === id);
    const newDebt = { id, name, type, currency, limit, initialDebt, rate, installment, status: 'Activo' };
    
    if (dIdx !== -1) {
        db.debts[dIdx] = newDebt;
    } else {
        db.debts.push(newDebt);
    }
    
    saveDatabase();
    document.getElementById('debt-form').reset();
    document.getElementById('debt-id').value = '';
    onDebtTypeChange();
    renderCreditsPanel();
}

function renderCreditsPanel() {
    onDebtTypeChange();
    const tbody = document.getElementById('debts-list-tbody');
    tbody.innerHTML = '';
    
    // Populate debt currency dropdown with Full Currency List & Favorites
    const curSelect = document.getElementById('debt-currency');
    if (curSelect) {
        populateCurrencySelect(curSelect);
    }
    
    const balances = getAccountBalances();
    const loans = getLoanBalances();

    db.debts.forEach(d => {
        let outstanding = 0;
        let available = '-';
        
        if (d.type === 'Tarjeta de Crédito') {
            outstanding = balances[d.name] ? Math.abs(balances[d.name].current) : 0;
            available = Math.max(0, d.limit - outstanding);
        } else {
            outstanding = loans[d.name] ? loans[d.name].remaining : 0;
        }

        const isCOP = d.currency === 'COP';
        
        const row = document.createElement('tr');
        row.innerHTML = `
            <td><strong>${d.name}</strong></td>
            <td>${d.type}</td>
            <td class="text-right">${d.limit.toLocaleString(isCOP ? 'es-CO' : 'en-US')} ${d.currency}</td>
            <td class="text-center">${d.rate > 0 ? d.rate + '%' : '-'}</td>
            <td class="text-right">${d.type === 'Préstamo con Interés' ? d.installment.toLocaleString(isCOP ? 'es-CO' : 'en-US') + ' ' + d.currency : '-'}</td>
            <td class="text-right amount-negative">${Math.round(outstanding).toLocaleString(isCOP ? 'es-CO' : 'en-US')} ${d.currency}</td>
            <td class="text-right amount-positive">${d.type === 'Tarjeta de Crédito' ? Math.round(available).toLocaleString(isCOP ? 'es-CO' : 'en-US') + ' ' + d.currency : '-'}</td>
            <td class="text-center">
                <span class="badge ${d.status === 'Pagado' ? 'badge-paid' : 'badge-active'}">${d.status}</span>
            </td>
            <td class="text-center">
                <button onclick="deleteDebt('${d.id}', '${d.name}')" style="background:transparent; border:none; color:var(--color-expense); cursor:pointer;">Eliminar</button>
            </td>
        `;
        tbody.appendChild(row);
    });
}

function deleteDebt(id, name) {
    if (confirm(`¿Eliminar la deuda "${name}"?`)) {
        db.debts = db.debts.filter(d => d.id !== id);
        // Clean up from db.accounts if it existed historically
        db.accounts = db.accounts.filter(a => a.name !== name);
        saveDatabase();
        renderCreditsPanel();
    }
}

// 8. BUDGET MANAGEMENT
// Helper to get month number
function getMonthNumber(monthName) {
    const months = {
        "Enero": "01", "Febrero": "02", "Marzo": "03", "Abril": "04",
        "Mayo": "05", "Junio": "06", "Julio": "07", "Agosto": "08",
        "Septiembre": "09", "Octubre": "10", "Noviembre": "11", "Diciembre": "12"
    };
    return months[monthName] || "01";
}

// Helper to query monthly budgets (supports historical auto-inheritance and annual summaries)
function getMonthlyBudget(year, monthName) {
    if (monthName === 'Todo el Año') {
        let annualBudgets = {};
        const months = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
        db.categories.expense.forEach(cat => {
            annualBudgets[cat] = 0;
        });
        
        months.forEach(m => {
            const mBudget = getSingleMonthBudget(year, m);
            db.categories.expense.forEach(cat => {
                annualBudgets[cat] += (mBudget[cat] || 0);
            });
        });
        return annualBudgets;
    }
    
    return getSingleMonthBudget(year, monthName);
}

function getSingleMonthBudget(year, monthName) {
    const key = `${year}-${getMonthNumber(monthName)}`;
    if (db.budgets && db.budgets[key]) {
        return db.budgets[key];
    }
    
    // Inheritance: Find the closest historical month with a budget
    if (!db.budgets) return {};
    const keys = Object.keys(db.budgets).filter(k => k < key).sort();
    if (keys.length > 0) {
        const closestKey = keys[keys.length - 1];
        return db.budgets[closestKey];
    }
    
    return {};
}

// 8. BUDGET MANAGEMENT
function populateBudgetDropdowns() {
    const sel = document.getElementById('budget-cat');
    sel.innerHTML = '';
    db.categories.expense.forEach(c => {
        const opt = document.createElement('option');
        opt.value = c;
        opt.innerText = c;
        sel.appendChild(opt);
    });
}

function saveBudgetLimit(e) {
    e.preventDefault();
    const selMonth = document.getElementById('filter-month').value;
    const selYear = document.getElementById('filter-year').value;
    
    if (selMonth === 'Todo el Año') {
        alert("Por favor selecciona un mes específico para configurar un presupuesto.");
        return;
    }
    
    const key = `${selYear}-${getMonthNumber(selMonth)}`;
    const cat = document.getElementById('budget-cat').value;
    const amount = Number(document.getElementById('budget-amount').value);
    
    // Convert input from primaryCurrency to COP base for internal storage
    const primaryCurrency = db.userPreferences.primaryCurrency || 'COP';
    const amountCOP = convertCurrency(amount, primaryCurrency, 'COP');
    
    // If no specific budget exists for this month yet, clone from inherited
    if (!db.budgets[key]) {
        const inherited = getSingleMonthBudget(selYear, selMonth);
        db.budgets[key] = { ...inherited };
    }
    
    db.budgets[key][cat] = amountCOP;
    saveDatabase();
    document.getElementById('budget-form').reset();
    renderBudgetReport();
}

function renderBudgetReport() {
    const tbody = document.getElementById('budget-report-tbody');
    tbody.innerHTML = '';

    const selMonth = document.getElementById('filter-month').value;
    const selYear = document.getElementById('filter-year').value;

    // Handle warning and form disable states for "Todo el Año"
    const warning = document.getElementById('budget-warning');
    const formInputs = document.querySelectorAll('#budget-form input, #budget-form select, #budget-form button');
    
    if (selMonth === 'Todo el Año') {
        if (warning) warning.style.display = 'block';
        formInputs.forEach(el => el.disabled = true);
    } else {
        if (warning) warning.style.display = 'none';
        formInputs.forEach(el => el.disabled = false);
    }

    const primaryCurrency = db.userPreferences.primaryCurrency || 'COP';

    // Update table headers and input labels
    const thLimit = document.getElementById('th-budget-limit');
    const thActual = document.getElementById('th-budget-actual');
    const thDiff = document.getElementById('th-budget-diff');
    const lblAmount = document.getElementById('lbl-budget-amount');

    if (thLimit) thLimit.innerText = `Presupuesto (${primaryCurrency})`;
    if (thActual) thActual.innerText = `Gasto Real (${primaryCurrency})`;
    if (thDiff) thDiff.innerText = `Diferencia (${primaryCurrency})`;
    if (lblAmount) lblAmount.innerText = `Límite Mensual (${primaryCurrency})`;

    const activeBudgets = getMonthlyBudget(selYear, selMonth);

    db.categories.expense.forEach(cat => {
        const limitCOP = activeBudgets[cat] || 0;
        const limitPrimary = convertCurrency(limitCOP, 'COP', primaryCurrency);

        // Sum actual expenses
        const actualCOP = db.transactions
            .filter(t => t.cat === cat && t.type.startsWith('Gasto') && 
                         (selMonth === 'Todo el Año' || getTransactionMonthAndYear(t.date).month === selMonth) && 
                         getTransactionMonthAndYear(t.date).year === selYear)
            .reduce((acc, curr) => acc + convertCurrency(Number(curr.amount), curr.currency, 'COP'), 0);
            
        const actualPrimary = convertCurrency(actualCOP, 'COP', primaryCurrency);

        const diffPrimary = limitPrimary - actualPrimary;
        const execPct = limitPrimary === 0 ? 0 : (actualPrimary / limitPrimary) * 100;
        
        const row = document.createElement('tr');
        row.innerHTML = `
            <td><strong>${cat}</strong></td>
            <td class="text-right">${primaryCurrency === 'COP' ? '$' + Math.round(limitPrimary).toLocaleString('es-CO') : '$' + limitPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}</td>
            <td class="text-right">${primaryCurrency === 'COP' ? '$' + Math.round(actualPrimary).toLocaleString('es-CO') : '$' + actualPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}</td>
            <td class="text-right ${diffPrimary < 0 ? 'amount-negative' : 'amount-positive'}">${primaryCurrency === 'COP' ? '$' + Math.round(diffPrimary).toLocaleString('es-CO') : '$' + diffPrimary.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${primaryCurrency}</td>
            <td class="text-right" style="font-weight:700;">${limitPrimary === 0 ? '-' : execPct.toFixed(1) + '%'}</td>
        `;
        tbody.appendChild(row);
    });
}

// 9. CONFIGURATION PANEL
function renderConfigPanel() {
    // Populate Account Config Currency Dropdown dynamically with full currency list & favorites
    const accCurSelect = document.getElementById('config-acc-currency');
    if (accCurSelect) {
        populateCurrencySelect(accCurSelect);
    }

    // Pre-select Primary Currency in Config Select
    const primaryCurSelect = document.getElementById('config-primary-currency');
    if (primaryCurSelect) {
        primaryCurSelect.value = db.userPreferences.primaryCurrency || 'COP';
    }

    // Render Favorite Currencies checkboxes list dynamically
    const favCheckboxesContainer = document.getElementById('fav-currencies-checkboxes');
    if (favCheckboxesContainer) {
        favCheckboxesContainer.innerHTML = '';
        const allCurrencies = ['COP', 'USD', 'EUR', 'MXN', 'GBP', 'CAD', 'CLP', 'BRL', 'ARS', 'JPY'];
        const favs = db.userPreferences.favoriteCurrencies || ['COP', 'USD', 'EUR', 'MXN', 'CLP'];
        allCurrencies.forEach(c => {
            const label = document.createElement('label');
            label.style.display = 'flex';
            label.style.alignItems = 'center';
            label.style.gap = '4px';
            label.style.fontSize = '12px';
            label.style.cursor = 'pointer';
            
            const isChecked = favs.includes(c) ? 'checked' : '';
            label.innerHTML = `
                <input type="checkbox" name="fav-currency" value="${c}" ${isChecked} onchange="validateFavoriteCurrenciesLimit(this)">
                <span>${c}</span>
            `;
            favCheckboxesContainer.appendChild(label);
        });
    }

    // Accounts list
    const accList = document.getElementById('config-accounts-list');
    accList.innerHTML = '';
    db.accounts.forEach(a => {
        const startTrans = db.transactions.find(t => t.type === 'Saldo Inicial' && t.acc === a.name);
        const startingBalance = startTrans ? Number(startTrans.amount) : 0;
        const item = document.createElement('div');
        item.className = 'config-item';
        item.innerHTML = `
            <span><strong>${a.name}</strong> (${a.currency}) - Saldo Inicial: ${startingBalance.toLocaleString()} ${a.currency}</span>
            <div style="display:flex; gap:6px;">
                <button class="btn-secondary" style="padding:2px 8px; font-size:11px;" onclick="editAccount('${a.name}')">Editar</button>
                <button class="config-btn-delete" onclick="deleteConfigItem('account', '${a.name}')">Eliminar</button>
            </div>
        `;
        accList.appendChild(item);
    });

    // Expenses Categories list
    const expList = document.getElementById('config-expense-cats');
    expList.innerHTML = '';
    db.categories.expense.forEach(c => {
        const item = document.createElement('div');
        item.className = 'config-item';
        item.innerHTML = `
            <span>${c}</span>
            <button class="config-btn-delete" onclick="deleteConfigItem('expenseCat', '${c}')">×</button>
        `;
        expList.appendChild(item);
    });

    // Incomes Categories list
    const incList = document.getElementById('config-income-cats');
    incList.innerHTML = '';
    db.categories.income.forEach(c => {
        const item = document.createElement('div');
        item.className = 'config-item';
        item.innerHTML = `
            <span>${c}</span>
            <button class="config-btn-delete" onclick="deleteConfigItem('incomeCat', '${c}')">×</button>
        `;
        incList.appendChild(item);
    });

    // Investments Platforms list
    const invList = document.getElementById('config-investments-list');
    invList.innerHTML = '';
    db.investments.forEach(i => {
        const item = document.createElement('div');
        item.className = 'config-item';
        item.innerHTML = `
            <span><strong>${i.ticker}</strong> (en ${i.accName}) - Unidades Poseídas: <strong>${i.initialQty || 0} u.</strong></span>
            <div style="display:flex; gap:6px;">
                <button class="btn-secondary" style="padding:2px 8px; font-size:11px;" onclick="editInvestment('${i.ticker}', '${i.accName}')">Editar</button>
                <button class="config-btn-delete" onclick="deleteConfigItem('investment', '${i.ticker}', '${i.accName}')">Eliminar</button>
            </div>
        `;
        invList.appendChild(item);
    });

    // Populate investment assets account select
    const configInvAccSelect = document.getElementById('config-inv-acc');
    if (configInvAccSelect) {
        const prevInvAcc = configInvAccSelect.value;
        configInvAccSelect.innerHTML = '';
        db.accounts.forEach(a => {
            const opt = document.createElement('option');
            opt.value = a.name;
            opt.innerText = a.name;
            configInvAccSelect.appendChild(opt);
        });
        if (prevInvAcc && Array.from(configInvAccSelect.options).some(o => o.value === prevInvAcc)) {
            configInvAccSelect.value = prevInvAcc;
        }
    }

    // Populate investment currency select (defaults to Unidades)
    const configInvCurrSelect = document.getElementById('config-inv-currency');
    if (configInvCurrSelect) {
        const currentVal = configInvCurrSelect.value || 'Unidades';
        populateCurrencySelect(configInvCurrSelect, currentVal, true, true);
    }

    // Local Restore Points (Snapshots) list
    const snapList = document.getElementById('config-snapshots-list');
    if (snapList) {
        snapList.innerHTML = '';
        const snapshots = JSON.parse(localStorage.getItem('control_finanzas_db_snapshots')) || [];
        if (snapshots.length === 0) {
            snapList.innerHTML = '<span style="font-size:12px; color:var(--text-secondary);">No hay puntos de restauración locales disponibles aún.</span>';
        } else {
            snapshots.forEach(s => {
                const dateStr = new Date(s.timestamp).toLocaleString('es-CO');
                const item = document.createElement('div');
                item.className = 'config-item';
                item.innerHTML = `
                    <span>Copia de seguridad - <strong>${dateStr}</strong></span>
                    <div>
                        <button class="btn-secondary" style="padding:4px 8px; font-size:11px; margin-right:6px;" onclick="restoreLocalSnapshot(${s.timestamp})">Restaurar</button>
                        <button class="config-btn-delete" onclick="deleteLocalSnapshot(${s.timestamp})">×</button>
                    </div>
                `;
                snapList.appendChild(item);
            });
        }
    }
}

function validateFavoriteCurrenciesLimit(checkbox) {
    const checked = document.querySelectorAll('input[name="fav-currency"]:checked');
    if (checked.length > 5) {
        checkbox.checked = false;
        showToast("⚠️ Solo puedes seleccionar hasta 5 divisas preferidas.", "warning");
    }
}

function saveCurrencyPreferences(e) {
    e.preventDefault();
    const primary = document.getElementById('config-primary-currency').value;
    const checkedBoxes = document.querySelectorAll('input[name="fav-currency"]:checked');
    
    let favs = Array.from(checkedBoxes).map(cb => cb.value);
    if (favs.length === 0) {
        showToast("⚠️ Debes seleccionar al menos 1 divisa preferida.", "warning");
        return;
    }
    
    // Ensure the primary currency is in the favorites list
    if (!favs.includes(primary)) {
        if (favs.length < 5) {
            favs.push(primary);
        } else {
            showToast(`⚠️ Tu divisa principal (${primary}) debe ser parte de tus divisas favoritas. Desmarca otra divisa favorita primero para poder guardarla.`, "warning");
            return;
        }
    }
    
    db.userPreferences.primaryCurrency = primary;
    db.userPreferences.favoriteCurrencies = favs;
    saveDatabase();
    
    // Refresh calculations and UI across the app
    updateTRMDisplay();
    calculateAndRenderDashboard();
    renderConfigPanel();
    showToast("💾 Preferencias de divisas guardadas correctamente.", "info");
}

function addAccount(e) {
    e.preventDefault();
    const name = document.getElementById('config-acc-name').value;
    const currency = document.getElementById('config-acc-currency').value;

    if (db.accounts.some(a => a.name === name)) {
        alert("Ya existe una cuenta con este nombre.");
        return;
    }

    db.accounts.push({ name, currency });
    saveDatabase();
    document.getElementById('config-acc-name').value = '';
    renderConfigPanel();
}

function saveAccountStartingBalance(e) {
    e.preventDefault();
    const accName = document.getElementById('config-starting-acc').value;
    const balance = Number(document.getElementById('config-starting-balance').value);

    const acc = db.accounts.find(a => a.name === accName);
    if (!acc) return;

    // Check if a starting balance transaction already exists for this account
    let t = db.transactions.find(trans => trans.type === 'Saldo Inicial' && trans.acc === accName);
    if (t) {
        t.amount = balance;
        t.currency = acc.currency; // ensure it matches account currency
    } else {
        db.transactions.push({
            id: `starting-balance-${accName}-${Date.now()}`,
            date: new Date().toISOString().slice(0, 10),
            type: 'Saldo Inicial',
            cat: 'Saldo Inicial',
            desc: `Saldo inicial de la cuenta ${accName}`,
            currency: acc.currency,
            amount: balance,
            acc: accName
        });
    }
    saveDatabase();
    renderConfigPanel();
    calculateAndRenderDashboard();
    showToast("💾 Saldo inicial guardado correctamente.", "info");
}

function saveAssetUnitPriceForm(e) {
    e.preventDefault();
    const assetSelect = document.getElementById('config-starting-asset');
    const selectedAssetVal = assetSelect.value; // format: "ticker|accName"
    const price = Number(document.getElementById('config-asset-price').value);

    if (!selectedAssetVal) return;
    const [ticker, accName] = selectedAssetVal.split('|');

    const inv = db.investments.find(i => i.ticker === ticker && i.accName === accName);
    if (inv) {
        inv.unitPrice = price;
        // Also update existing transactions of this asset to use this price if they don't have t.price set yet!
        db.transactions.forEach(t => {
            if (t.type && t.type.startsWith('Inversión') && t.cat === ticker && t.acc === accName) {
                if (t.currency === 'Unidades' && !('price' in t)) {
                    t.price = price;
                }
            }
        });
        saveDatabase();
        renderConfigPanel();
        calculateAndRenderDashboard();
        showToast("💾 Precio por unidad guardado correctamente.", "info");
        document.getElementById('config-asset-price').value = '';
    }
}

function addCategory(e, type) {
    e.preventDefault();
    const input = document.getElementById(`config-cat-${type}`);
    const name = input.value.trim();

    if (db.categories[type].includes(name)) {
        alert("Ya existe esta categoría.");
        return;
    }

    db.categories[type].push(name);
    saveDatabase();
    input.value = '';
    renderConfigPanel();
}

function editAccount(name) {
    const acc = db.accounts.find(a => a.name === name);
    if (!acc) return;
    
    const startTrans = db.transactions.find(t => t.type === 'Saldo Inicial' && t.acc === name);
    const currentStartBalance = startTrans ? Number(startTrans.amount) : 0;
    
    document.getElementById('config-acc-original-name').value = name;
    document.getElementById('config-acc-name').value = acc.name;
    document.getElementById('config-acc-currency').value = acc.currency;
    document.getElementById('config-acc-initial-balance').value = currentStartBalance;
    
    const btnSave = document.getElementById('btn-save-acc');
    const btnCancel = document.getElementById('btn-cancel-acc');
    const title = document.getElementById('title-config-acc');
    
    if (btnSave) btnSave.innerText = 'Guardar Cambios';
    if (btnCancel) btnCancel.style.display = 'block';
    if (title) title.innerText = `Editar Cuenta: ${acc.name}`;
    
    document.getElementById('form-config-acc').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function cancelAccountEdit() {
    document.getElementById('config-acc-original-name').value = '';
    document.getElementById('form-config-acc').reset();
    
    const btnSave = document.getElementById('btn-save-acc');
    const btnCancel = document.getElementById('btn-cancel-acc');
    const title = document.getElementById('title-config-acc');
    
    if (btnSave) btnSave.innerText = 'Guardar Cuenta';
    if (btnCancel) btnCancel.style.display = 'none';
    if (title) title.innerText = 'Cuentas y Saldos Iniciales';
}

function saveAccountForm(e) {
    e.preventDefault();
    const originalName = document.getElementById('config-acc-original-name').value;
    const name = document.getElementById('config-acc-name').value.trim();
    const currency = document.getElementById('config-acc-currency').value;
    const initialBalance = Number(document.getElementById('config-acc-initial-balance').value) || 0;

    if (!name) return;

    if (originalName) {
        // Editing existing account
        const acc = db.accounts.find(a => a.name === originalName);
        if (!acc) return;

        if (name !== originalName && db.accounts.some(a => a.name === name)) {
            alert("Ya existe una cuenta con este nombre.");
            return;
        }

        acc.name = name;
        acc.currency = currency;

        // Update name references across transactions & investments
        if (name !== originalName) {
            db.transactions.forEach(t => {
                if (t.acc === originalName) t.acc = name;
                if (t.cat === originalName && t.type === 'Transferencia') t.cat = name;
            });
            db.investments.forEach(inv => {
                if (inv.accName === originalName) inv.accName = name;
            });
        }

        // Update starting balance transaction
        const startTrans = db.transactions.find(t => t.type === 'Saldo Inicial' && t.acc === (name !== originalName ? name : originalName));
        if (startTrans) {
            startTrans.acc = name;
            startTrans.amount = initialBalance;
            startTrans.currency = currency;
        } else if (initialBalance !== 0) {
            db.transactions.unshift({
                id: String(Date.now()),
                date: new Date().toISOString().slice(0, 10),
                acc: name,
                type: 'Saldo Inicial',
                cat: 'Saldo Inicial',
                amount: initialBalance,
                currency: currency,
                note: 'Saldo Inicial'
            });
        }

        cancelAccountEdit();
        saveDatabase();
        initApp();
        showToast("💾 Cuenta actualizada correctamente.", "info");
    } else {
        // Adding new account
        if (db.accounts.some(a => a.name === name)) {
            alert("Ya existe una cuenta con este nombre.");
            return;
        }

        db.accounts.push({ name, currency });

        if (initialBalance !== 0) {
            db.transactions.unshift({
                id: String(Date.now()),
                date: new Date().toISOString().slice(0, 10),
                acc: name,
                type: 'Saldo Inicial',
                cat: 'Saldo Inicial',
                amount: initialBalance,
                currency: currency,
                note: 'Saldo Inicial'
            });
        }

        cancelAccountEdit();
        saveDatabase();
        initApp();
        showToast("💾 Nueva cuenta creada correctamente.", "info");
    }
}

function editInvestment(ticker, accName) {
    const inv = db.investments.find(i => i.ticker === ticker && i.accName === accName);
    if (!inv) return;

    document.getElementById('config-inv-original-id').value = `${ticker}|${accName}`;
    document.getElementById('config-inv-acc').value = inv.accName;
    document.getElementById('config-inv-ticker').value = inv.ticker;

    const startInvTrans = db.transactions.find(t => t.type === 'Inversión (Depósito)' && t.cat === ticker && t.acc === accName && (t.note === 'Saldo Inicial de Activo' || String(t.desc).startsWith('Saldo Inicial')));
    const initialQtyInput = document.getElementById('config-inv-initial-qty');
    if (initialQtyInput) {
        initialQtyInput.value = inv.initialQty !== undefined ? inv.initialQty : (startInvTrans ? Number(startInvTrans.amount) : 0);
    }

    const btnSave = document.getElementById('btn-save-inv');
    const btnCancel = document.getElementById('btn-cancel-inv');
    const title = document.getElementById('title-config-inv');

    if (btnSave) btnSave.innerText = 'Guardar Cambios';
    if (btnCancel) btnCancel.style.display = 'block';
    if (title) title.innerText = `Editar Activo: ${inv.ticker} (${inv.accName})`;

    document.getElementById('form-config-inv').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function cancelInvestmentEdit() {
    document.getElementById('config-inv-original-id').value = '';
    document.getElementById('form-config-inv').reset();

    const initialQtyInput = document.getElementById('config-inv-initial-qty');
    if (initialQtyInput) initialQtyInput.value = '';

    const btnSave = document.getElementById('btn-save-inv');
    const btnCancel = document.getElementById('btn-cancel-inv');
    const title = document.getElementById('title-config-inv');

    if (btnSave) btnSave.innerText = 'Guardar Activo';
    if (btnCancel) btnCancel.style.display = 'none';
    if (title) title.innerText = 'Plataformas de Inversión y Activos';
}

function saveInvestmentForm(e) {
    e.preventDefault();
    const originalKey = document.getElementById('config-inv-original-id').value;
    const accName = document.getElementById('config-inv-acc').value;
    const ticker = document.getElementById('config-inv-ticker').value.toUpperCase().trim();
    const initialQty = Number(document.getElementById('config-inv-initial-qty')?.value) || 0;

    if (!accName || !ticker) return;

    if (originalKey) {
        const [oldTicker, oldAccName] = originalKey.split('|');
        const inv = db.investments.find(i => i.ticker === oldTicker && i.accName === oldAccName);
        if (!inv) return;

        if ((ticker !== oldTicker || accName !== oldAccName) && db.investments.some(i => i.ticker === ticker && i.accName === accName)) {
            alert("Ya existe este activo en esta cuenta.");
            return;
        }

        inv.ticker = ticker;
        inv.accName = accName;
        inv.initialQty = initialQty;

        // Cascade updates to investment transactions
        if (ticker !== oldTicker || accName !== oldAccName) {
            db.transactions.forEach(t => {
                if (t.type && t.type.startsWith('Inversión') && t.cat === oldTicker && t.acc === oldAccName) {
                    t.cat = ticker;
                    t.acc = accName;
                }
            });
        }

        // Update or insert starting units transaction
        const targetTicker = ticker;
        const targetAcc = accName;
        const startInvTrans = db.transactions.find(t => t.type === 'Inversión (Depósito)' && (t.cat === targetTicker || t.cat === oldTicker) && (t.acc === targetAcc || t.acc === oldAccName) && (t.note === 'Saldo Inicial de Activo' || String(t.desc).startsWith('Saldo Inicial')));
        
        if (startInvTrans) {
            if (initialQty > 0) {
                startInvTrans.cat = targetTicker;
                startInvTrans.acc = targetAcc;
                startInvTrans.amount = initialQty;
                startInvTrans.currency = 'Unidades';
                startInvTrans.desc = `Saldo Inicial ${targetTicker}`;
            } else {
                db.transactions = db.transactions.filter(t => t.id !== startInvTrans.id);
            }
        } else if (initialQty > 0) {
            db.transactions.unshift({
                id: String(Date.now()),
                date: new Date().toISOString().slice(0, 10),
                acc: targetAcc,
                type: 'Inversión (Depósito)',
                cat: targetTicker,
                amount: initialQty,
                currency: 'Unidades',
                desc: `Saldo Inicial ${targetTicker}`,
                note: 'Saldo Inicial de Activo'
            });
        }

        cancelInvestmentEdit();
        saveDatabase();
        initApp();
        showToast("💾 Activo de inversión actualizado correctamente.", "info");
    } else {
        if (db.investments.some(i => i.ticker === ticker && i.accName === accName)) {
            alert("Ya existe este activo en esta cuenta.");
            return;
        }

        db.investments.push({
            ticker,
            accName,
            initialQty
        });

        if (initialQty > 0) {
            db.transactions.unshift({
                id: String(Date.now()),
                date: new Date().toISOString().slice(0, 10),
                acc: accName,
                type: 'Inversión (Depósito)',
                cat: ticker,
                amount: initialQty,
                currency: 'Unidades',
                desc: `Saldo Inicial ${ticker}`,
                note: 'Saldo Inicial de Activo'
            });
        }

        cancelInvestmentEdit();
        saveDatabase();
        initApp();
        showToast("💾 Activo de inversión añadido correctamente.", "info");
    }
}

function deleteConfigItem(type, identifier, extraIdentifier) {
    if (!confirm(`¿Estás seguro de que deseas eliminar este elemento?`)) return;

    if (type === 'account') {
        db.accounts = db.accounts.filter(a => a.name !== identifier);
        // Also clean up starting balance transaction of deleted account
        db.transactions = db.transactions.filter(t => !(t.type === 'Saldo Inicial' && t.acc === identifier));
    } else if (type === 'expenseCat') {
        db.categories.expense = db.categories.expense.filter(c => c !== identifier);
    } else if (type === 'incomeCat') {
        db.categories.income = db.categories.income.filter(c => c !== identifier);
    } else if (type === 'investment') {
        db.investments = db.investments.filter(i => !(i.ticker === identifier && i.accName === extraIdentifier));
    }

    saveDatabase();
    renderConfigPanel();
    calculateAndRenderDashboard();
}

// 10. ADVANCED UTILITIES & BACKUPS
function exportDatabase() {
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(db));
    const dlAnchorElem = document.createElement('a');
    dlAnchorElem.setAttribute("href", dataStr);
    dlAnchorElem.setAttribute("download", `Contabilidad_Backup_${new Date().toISOString().slice(0,10)}.json`);
    dlAnchorElem.click();
}

function triggerDatabaseImport() {
    document.getElementById('db-import-file').click();
}

function importDatabase(e) {
    const fileReader = new FileReader();
    fileReader.onload = function(event) {
        try {
            const parsed = JSON.parse(event.target.result);
            if (parsed.accounts && parsed.transactions && parsed.debts) {
                db = parsed;
                saveDatabase();
                initApp();
                alert("Base de datos importada con éxito.");
            } else {
                alert("El archivo no tiene el formato de base de datos correcto.");
            }
        } catch (err) {
            alert("Error al leer el archivo JSON.");
        }
    };
    fileReader.readAsText(e.target.files[0]);
}

function clearAllData() {
    if (confirm("ADVERTENCIA: ¿Estás seguro de borrar TODA la información de la base de datos de finanzas? Esto no se puede deshacer.")) {
        const syncEnabled = (db && db.userPreferences) ? db.userPreferences.googleSyncEnabled : false;
        db = {
            accounts: [],
            transactions: [],
            debts: [],
            budgets: {},
            categories: {
                expense: ['Alimentación', 'Vivienda', 'Transporte', 'Entretenimiento', 'Salud', 'Educación', 'Servicios', 'Otros'],
                income: ['Salario', 'Freelance', 'Inversiones', 'Regalos', 'Otros']
            },
            investments: [],
            userPreferences: {
                primaryCurrency: 'COP',
                favoriteCurrencies: ['COP', 'USD', 'EUR', 'MXN', 'CLP'],
                googleSyncEnabled: syncEnabled
            }
        };
        saveDatabase(); // Updates lastUpdated timestamp and triggers cloud sync to update Google Drive
        initApp();
        showToast("🧹 Base de datos reseteada y sincronizada en la nube.", "info");
    }
}

// 11. BANK IMPORT & OCR
// Toast Notification System
function showToast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        container.className = 'toast-container';
        document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `toast ${type === 'warning' ? 'toast-warning' : ''}`;
    toast.innerHTML = `<span>${message}</span>`;
    container.appendChild(toast);
    
    // Auto-remove after 5 seconds
    setTimeout(() => {
        toast.style.animation = 'slideDown 0.3s ease forwards';
        setTimeout(() => toast.remove(), 300);
    }, 5000);
}

// Budget Exceeded Warning System
function checkBudgetAlerts(cat, dateString) {
    if (!cat || !dateString) return;
    const dateParts = dateString.split('-');
    if (dateParts.length !== 3) return;
    
    const year = dateParts[0];
    const monthIndex = parseInt(dateParts[1]) - 1;
    const months = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    const monthName = months[monthIndex];
    
    const activeBudgets = getMonthlyBudget(year, monthName);
    const limitCOP = activeBudgets[cat] || 0;
    if (limitCOP === 0) return; // No budget defined
    
    // Sum actual expenses for this category in the month/year
    const actualCOP = db.transactions
        .filter(t => t.cat === cat && t.type.startsWith('Gasto') && 
                     getTransactionMonthAndYear(t.date).month === monthName && 
                     getTransactionMonthAndYear(t.date).year === year)
        .reduce((acc, curr) => acc + (curr.currency === 'COP' ? Number(curr.amount) : Number(curr.amount) * trmRate), 0);
        
    const pct = (actualCOP / limitCOP) * 100;
    if (pct >= 100) {
        showToast(`🚨 ¡Presupuesto Superado! Has consumido el ${pct.toFixed(0)}% de tu límite para "${cat}" en ${monthName} ${year} ($${Math.round(actualCOP).toLocaleString('es-CO')} / $${limitCOP.toLocaleString('es-CO')} COP).`, 'warning');
    } else if (pct >= 80) {
        showToast(`⚠️ ¡Presupuesto Cercano al Límite! Has consumido el ${pct.toFixed(0)}% para "${cat}" en ${monthName} ${year} ($${Math.round(actualCOP).toLocaleString('es-CO')} / $${limitCOP.toLocaleString('es-CO')} COP).`, 'warning');
    }
}

// 11. BANK IMPORT & OCR
function triggerFileSelect() {
    document.getElementById('bank-file').click();
}

function handleBankImport(e) {
    const file = e.target.files[0];
    if (file) handleImportedFile(file);
}

function handleImportedFile(file) {
    if (!file) return;

    const fileReader = new FileReader();
    
    // Check if CSV or Image
    if (file.name.endsWith('.csv')) {
        fileReader.onload = function(event) {
            parseCSVTransactions(event.target.result);
        };
        fileReader.readAsText(file);
    } else if (file.type.startsWith('image/')) {
        // Simulate OCR extraction for receipt image
        showToast("📸 Escaneando recibo con OCR local... (Simulado)", "info");
        setTimeout(() => {
            const simulatedAmount = Math.round(Math.random() * 80000) + 15000;
            const parsedTrans = {
                id: String(Date.now()),
                date: new Date().toISOString().slice(0, 10),
                type: 'Gasto Variable',
                cat: 'Alimentación',
                desc: 'OCR Gasto Escaneado (Comercio Local)',
                currency: 'COP',
                amount: simulatedAmount,
                acc: db.accounts[0] ? db.accounts[0].name : 'Efectivo'
            };
            // Autocomplete transaction form and switch to transactions tab for user review
            switchTab('transactions');
            document.getElementById('trans-id').value = '';
            document.getElementById('trans-date').value = parsedTrans.date;
            document.getElementById('trans-type').value = parsedTrans.type;
            
            // Populate categories dropdown for the selected transaction type
            populateDropdowns();
            
            document.getElementById('trans-cat').value = parsedTrans.cat;
            document.getElementById('trans-acc').value = parsedTrans.acc;
            document.getElementById('trans-desc').value = parsedTrans.desc;
            document.getElementById('trans-currency').value = parsedTrans.currency;
            document.getElementById('trans-amount').value = parsedTrans.amount;
            
            showToast(`📸 Recibo escaneado: Datos cargados en el formulario para tu revisión.`, "info");
        }, 1500);
    } else {
        showToast("⚠️ Formato no soportado. Sube un CSV o imagen de recibo.", "warning");
    }
}

function parseCSVDate(dateStr) {
    if (!dateStr) return new Date().toISOString().slice(0, 10);
    const clean = dateStr.replace(/["']/g, '').trim();
    if (clean.includes('/')) {
        const parts = clean.split('/');
        if (parts.length === 3) {
            if (parts[0].length === 4) {
                return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
            }
            return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        }
    } else if (clean.includes('-')) {
        const parts = clean.split('-');
        if (parts.length === 3) {
            if (parts[0].length === 4) {
                return clean;
            }
            return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        }
    }
    return new Date().toISOString().slice(0, 10);
}

function autoCategorize(desc) {
    if (!desc) return 'Otros';
    const d = desc.toLowerCase();
    if (d.includes('exito') || d.includes('carulla') || d.includes('jumbo') || d.includes('d1') || d.includes('ara') || d.includes('olimpica') || d.includes('supermercado') || d.includes('mercado') || d.includes('comida') || d.includes('restaurante') || d.includes('crepes') || d.includes('pizza') || d.includes('rappi') || d.includes('domicilio')) {
        return 'Alimentación';
    }
    if (d.includes('uber') || d.includes('cabify') || d.includes('didi') || d.includes('gasol') || d.includes('terpel') || d.includes('primax') || d.includes('transmilenio') || d.includes('peaje') || d.includes('transporte') || d.includes('gas') || d.includes('taxis')) {
        return 'Transporte';
    }
    if (d.includes('netflix') || d.includes('spotify') || d.includes('youtube') || d.includes('disney') || d.includes('prime') || d.includes('suscripcion') || d.includes('apple')) {
        return 'Suscripciones';
    }
    if (d.includes('sura') || d.includes('colmedica') || d.includes('salud') || d.includes('drogueria') || d.includes('farmacia') || d.includes('medico') || d.includes('consultorio')) {
        return 'Salud';
    }
    if (d.includes('arriendo') || d.includes('administracion') || d.includes('alquiler') || d.includes('casa') || d.includes('inmobiliaria')) {
        return 'Vivienda';
    }
    if (d.includes('claro') || d.includes('tigo') || d.includes('movistar') || d.includes('epm') || d.includes('codensa') || d.includes('servicios') || d.includes('luz') || d.includes('agua') || d.includes('internet')) {
        return 'Servicios Públicos';
    }
    if (d.includes('binance') || d.includes('hapi') || d.includes('broker') || d.includes('cdt') || d.includes('acciones') || d.includes('invertir') || d.includes('tyba')) {
        return 'Inversiones';
    }
    return 'Otros';
}

function parseCSVTransactions(text) {
    try {
        const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
        if (lines.length < 2) {
            showToast("⚠️ El archivo CSV está vacío o no contiene suficientes filas.", "warning");
            return;
        }

        // Determine delimiter (comma or semicolon)
        const separator = lines[0].includes(';') ? ';' : ',';
        const headers = lines[0].split(separator).map(h => h.toLowerCase().replace(/["']/g, '').trim());

        // Find column indices
        let dateIdx = headers.findIndex(h => h.includes('fecha') || h.includes('date') || h.includes('dia') || h.includes('timestamp'));
        let descIdx = headers.findIndex(h => h.includes('desc') || h.includes('concepto') || h.includes('concept') || h.includes('concept') || h.includes('detail') || h.includes('establecimiento') || h.includes('detalle') || h.includes('beneficiary'));
        let amountIdx = headers.findIndex(h => h.includes('monto') || h.includes('valor') || h.includes('amount') || h.includes('debito') || h.includes('credito') || h.includes('valor cop'));

        // Fallbacks if not detected
        dateIdx = dateIdx !== -1 ? dateIdx : 0;
        descIdx = descIdx !== -1 ? descIdx : (headers.length > 1 ? 1 : 0);
        amountIdx = amountIdx !== -1 ? amountIdx : (headers.length > 2 ? 2 : 0);

        let addedCount = 0;
        let importedExpenses = [];

        for (let i = 1; i < lines.length; i++) {
            const cols = lines[i].split(separator).map(c => c.replace(/["']/g, '').trim());
            if (cols.length > Math.max(dateIdx, descIdx, amountIdx)) {
                const rawDate = cols[dateIdx];
                const rawDesc = cols[descIdx];
                const rawAmount = cols[amountIdx];

                const amountVal = Math.abs(Number(rawAmount.replace(/[^0-9.-]/g, ''))); // clean currency symbols
                if (isNaN(amountVal) || amountVal === 0) continue;

                const formattedDate = parseCSVDate(rawDate);
                const isExpense = Number(rawAmount.replace(/[^0-9.-]/g, '')) < 0;
                const type = isExpense ? 'Gasto Variable' : 'Ingreso Extra';
                const category = autoCategorize(rawDesc);

                const newTrans = {
                    id: String(Date.now() + i),
                    date: formattedDate,
                    type: type,
                    cat: category,
                    desc: rawDesc || 'Transacción Importada',
                    currency: 'COP', // Default to COP
                    amount: amountVal,
                    acc: db.accounts[0] ? db.accounts[0].name : 'Efectivo'
                };

                db.transactions.push(newTrans);
                addedCount++;

                if (isExpense) {
                    importedExpenses.push(newTrans);
                }
            }
        }

        if (addedCount > 0) {
            saveDatabase();
            renderTransactionsList();
            showToast(`✅ Importador Bancario: Se cargaron ${addedCount} transacciones.`, "info");
            
            // Check budget warnings for the imported categories (using unique values)
            const uniqueCategories = [...new Set(importedExpenses.map(e => e.cat))];
            uniqueCategories.forEach(cat => {
                const firstMatch = importedExpenses.find(e => e.cat === cat);
                if (firstMatch) {
                    checkBudgetAlerts(cat, firstMatch.date);
                }
            });
        } else {
            showToast("⚠️ No se detectaron transacciones válidas en el archivo CSV.", "warning");
        }
    } catch (err) {
        console.error(err);
        showToast("❌ Error al analizar el archivo CSV bancario.", "warning");
    }
}

// 12. INITIALIZER
function initApp() {
    // Set default month and year to current date
    const now = new Date();
    const months = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    const currentMonth = months[now.getMonth()];
    const currentYear = String(now.getFullYear());
    
    document.getElementById('filter-month').value = currentMonth;
    document.getElementById('filter-year').value = currentYear;
    
    // Prefill transaction date with today
    const dateInput = document.getElementById('trans-date');
    if (dateInput) {
        dateInput.value = now.toISOString().slice(0, 10);
    }

    // Listeners for month/year filter changes
    document.getElementById('filter-month').addEventListener('change', () => {
        calculateAndRenderDashboard();
        if (document.getElementById('tab-budget').classList.contains('active')) {
            renderBudgetReport();
        }
    });
    document.getElementById('filter-year').addEventListener('change', () => {
        calculateAndRenderDashboard();
        if (document.getElementById('tab-budget').classList.contains('active')) {
            renderBudgetReport();
        }
    });
    
    // Register Service Worker for PWA (Offline Support)
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('./sw.js')
                .then(reg => console.log('PWA Service Worker registered successfully!', reg.scope))
                .catch(err => console.warn('PWA Service Worker registration failed:', err));
        });
    }

    // Bind Drag & Drop event listeners to import-zone
    const dropZone = document.querySelector('.import-zone');
    if (dropZone) {
        dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropZone.classList.add('dragover');
        });
        dropZone.addEventListener('dragleave', () => {
            dropZone.classList.remove('dragover');
        });
        dropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropZone.classList.remove('dragover');
            const file = e.dataTransfer.files[0];
            if (file) {
                handleImportedFile(file);
            }
        });
    }

    // Update TRM display
    updateTRMDisplay();

    // Load dashboard
    calculateAndRenderDashboard();
}
