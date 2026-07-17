# Kibo — Control Financiero Personal (Premium PWA)

Este proyecto es una aplicación web progresiva (PWA) de contabilidad y gestión de finanzas personales con un diseño moderno, oscuro y *Glassmorphic*. La aplicación es 100% del lado del cliente, utilizando almacenamiento local (`localStorage`) para la persistencia de datos, garantizando privacidad absoluta y la posibilidad de operar completamente sin conexión a internet.

---

## 🚀 1. Guía de Inicio Rápido (Local)

Debido a que la aplicación utiliza Web Workers (para PWA) e integra importaciones, es recomendable servirla a través de un servidor HTTP local para evitar restricciones de seguridad de protocolo `file://` (como CORS).

### Opción A: Usando Python (Recomendado si tienes Python instalado)
Ejecuta el siguiente comando en la terminal desde la carpeta raíz del proyecto:
```bash
python -m http.server 8000
```
Luego abre en tu navegador: [http://localhost:8000](http://localhost:8000)

### Opción B: Usando Node.js
Si prefieres usar Node/npm, puedes levantar un servidor con un comando rápido:
```bash
npx http-server -p 8000
```
Luego abre en tu navegador: [http://localhost:8000](http://localhost:8000)

---

## 🛠️ 2. Arquitectura de Archivos

El sistema está diseñado de manera modular y minimalista:
* **`index.html`**: Contiene la estructura completa de la interfaz en una sola página (SPA) dividida en 5 secciones principales (Dashboard, Transacciones, Créditos, Presupuesto y Ajustes).
* **`style.css`**: Contiene el sistema de diseño completo. Implementa la estética *Glassmorphic* con fondo pizarra (`#0F172A`), bordes translúcidos y colores de acento verde menta (`#10B981`) para elementos positivos e ingresos, y carmín (`#F43F5E`) para egresos e indicadores de alerta.
* **`app.js`**: El motor lógico principal. Gobierna el estado de la base de datos, el flujo de cambio de divisas (TRM), el cálculo de balances, la integración de gráficos interactivos (Chart.js) y las utilidades avanzadas (OCR e importador).
* **`sw.js`**: Service Worker de la PWA. Caché local de recursos estáticos para dar soporte y funcionamiento 100% sin conexión a internet.
* **`manifest.json`**: Configura las propiedades de instalación de la PWA en dispositivos móviles y de escritorio.

---

## 📊 3. Modelo de Datos y Entidades

La base de datos local se guarda bajo la llave `control_finanzas_db` en el `localStorage` en formato JSON con la siguiente estructura:

* **`userPreferences`**: Almacena la divisa principal del dashboard y presupuestos (ej. `COP`, `USD`) y una lista de hasta 5 divisas favoritas de acceso rápido en formularios.
* **`accounts`**: Lista de cuentas bancarias del usuario (nombre y divisa de origen). El saldo inicial se desacopla y se registra como una transacción del tipo `Saldo Inicial` para consistencia matemática.
* **`investments`**: Lista de activos configurados por bróker (ticker, cuenta del bróker y precio unitario actual en USD).
* **`debts`**: Obligaciones del usuario (créditos o tarjetas de crédito) con sus límites, tasas de interés y cuotas fijas.
* **`transactions`**: Libro mayor donde cada movimiento contiene `date`, `type` (gasto, ingreso, transferencia, inversión, pago de crédito), `cat` (categoría o activo/tarjeta destino), `desc`, `currency`, `amount`, `acc` (cuenta de origen) y `price` (precio del activo en USD bloqueado al momento de inversiones).
* **`budgets`**: Presupuestos mensuales configurados por mes/año (`YYYY-MM`) y categoría.

---

## 🧮 4. Algoritmos Financieros y Reglas de Negocio

### A. Consistencia de Balances y Costo Bloqueado de Inversiones
Para evitar que las unidades de activos históricos cambien de cantidad cuando el usuario actualiza el precio del mercado en la pestaña Ajustes:
1. Al registrar cualquier inversión (tanto en `Unidades` como en `Divisa Estándar`), el sistema bloquea el precio actual del mercado de ese momento bajo el atributo `price` de la transacción en el libro mayor.
2. En `getInvestmentsData`, el cálculo de unidades adquiridas se computa como:
   $$\text{Unidades} = \frac{\text{Monto en USD}}{\text{t.price}}$$
3. Esto garantiza que la cantidad de unidades compradas o vendidas en el pasado permanezca fija en el tiempo, mientras que la valoración actual en el Dashboard flota dinámicamente con el valor de mercado actual en Ajustes.

### B. Tarjetas de Crédito Unificadas
Para prevenir duplicaciones:
* Las tarjetas se crean y administran **exclusivamente en la pestaña Créditos** (no aparecen en Ajustes como cuentas bancarias).
* Se inyectan dinámicamente en el selector de transacciones con el sufijo `(TC)`.
* Su balance se calcula en tiempo real restando los consumos registrados (gastos) de los pagos imputados (abono de crédito).

### C. Amortización Compuesta de Créditos
Para préstamos con interés, el saldo insoluto restante se rige por la fórmula de saldo compuesto:
$$\text{Saldo Pendiente} = \max\left(0, P_0 (1 + r)^n - M \left[ \frac{(1 + r)^n - 1}{r} \right]\right)$$
*Donde:*
* $P_0$ = Monto Inicial Prestado.
* $r$ = Tasa de interés mensual (= Tasa Anual % / 12).
* $M$ = Valor de la cuota mensual fija.
* $n$ = Cantidad de transacciones de tipo `Crédito (Pago)` asociadas a dicho préstamo.

---

## 🤖 5. Funcionalidades Avanzadas e Inteligentes

1. **Autocompletado por OCR de Recibos**:
   El usuario puede arrastrar una foto de factura a la zona de importación. El motor simula la extracción y autocompleta directamente los campos en el formulario de la pestaña Transacciones para que el usuario revise y confirme antes de guardar.
2. **Importador Bancario CSV**:
   Carga archivos bancarios delimitados por comas o punto y coma. Autodetecta las columnas de fecha, descripción y monto, categorizando los comercios comunes (ej. Uber -> Transporte, Éxito -> Alimentación) mediante análisis de palabras clave.
3. **Puntos de Restauración locales (Snapshots)**:
   Antes de cualquier acción crítica que altere la base de datos, el sistema guarda una copia del estado JSON en un arreglo de snapshots del `localStorage` (límite de 5 copias), permitiendo al usuario revertir cualquier error con un clic desde Ajustes.
