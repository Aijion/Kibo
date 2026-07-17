# Especificación de Requisitos y Arquitectura: Control de Finanzas Personales

Este documento detalla la especificación de diseño técnico, modelo de datos, reglas de negocio y algoritmos de cálculo financiero que gobiernan la aplicación web de gestión contable. Sirve como especificación viva del sistema y guía técnica del software.

---

## 🎯 1. Objetivo General
Proporcionar una aplicación web progresiva (PWA) de contabilidad personal de nivel premium, enfocada en la facilidad de uso y la consistencia matemática. El sistema automatiza el cálculo del patrimonio neto, la gestión de portafolios multi-divisa con transacciones en unidades/efectivo, presupuestos históricos mensuales, amortización compuesta de créditos, respaldos locales (snapshots) y un importador bancario y OCR integrado.

---

## 🎨 2. Interfaz y Experiencia de Usuario (UI/UX)
- **Tema de Diseño**: Interfaz oscura moderna (*Glassmorphic*). Fondo principal pizarra (`#0F172A`), paneles translúcidos con bordes sutiles (`rgba(255,255,255,0.08)`), y acentos dinámicos usando verde menta/esmeralda (`#10B981`) para elementos positivos e ingresos, y carmín (`#F43F5E`) para egresos e indicadores de alerta.
- **Estructura Responsiva**: Diseño móvil primero (*Mobile-First*) con barra de navegación lateral colapsable (hamburguesa en dispositivos móviles) y un botón de acción flotante (FAB) para registro rápido de transacciones.
- **Gráficos Interactivos**:
  1. **Flujo de Caja mensual**: Gráfico de barras que compara Ingresos vs. Gastos del mes seleccionado.
  2. **Distribución del Portafolio**: Gráfico de anillo (*Doughnut*) que visualiza la ponderación de cada activo de inversión en función de su valor actual equivalente en la divisa principal.

---

## 📊 3. Modelo de Datos y Arquitectura de Entidades

La base de datos local se gestiona en una única estructura JSON unificada con las siguientes colecciones:

```mermaid
classDiagram
    class UserPreferences {
        +String primaryCurrency
        +List favoriteCurrencies
    }
    class Account {
        +String name
        +String currency
    }
    class Transaction {
        +String id
        +String date
        +String type
        +String cat
        +String desc
        +String currency
        +Number amount
        +String acc
        +Number price
    }
    class InvestmentAsset {
        +String ticker
        +String accName
        +Number unitPrice
    }
    class Debt {
        +String name
        +String type
        +String currency
        +Number limit
        +Number rate
        +Number installment
    }
    class Budget {
        +String yearMonth
        +Map limits
    }

    UserPreferences "1" --o "1" Database
    Account "*" --o "1" Database
    Transaction "*" --o "1" Database
    InvestmentAsset "*" --o "1" Database
    Debt "*" --o "1" Database
    Budget "*" --o "1" Database
```

### A. Preferencias de Divisas (`userPreferences`)
- **Divisa Principal**: La moneda base de la aplicación (ej: `COP`, `USD`, `EUR`). Todos los KPIs consolidados de caja, deudas, patrimonio neto y totales equivalentes en tablas se convierten y muestran en esta moneda.
- **Divisas Favoritas**: Una lista de hasta 5 divisas de acceso rápido para la selección rápida al registrar gastos en el formulario de transacciones.

### B. Cuentas Bancarias (`accounts`)
Las cuentas están completamente desacopladas de sus saldos iniciales:
- `name`: Identificador único de la cuenta (ej: *Bancolombia*, *Efectivo*, *Binance*).
- `currency`: Divisa de origen de la cuenta (ej: `COP`, `USD`).
- *Nota*: El saldo inicial se registra como una transacción especial en el libro mayor (`type: 'Saldo Inicial'`).

### C. Activos de Inversión (`investments`)
Los activos se configuran por separado del precio de mercado y las cantidades:
- `ticker`: Símbolo del activo (ej: `BTC`, `SPY`, `AAPL`).
- `accName`: Cuenta (bróker) a la que está vinculado (ej: `Binance`, `Hapi`).
- `unitPrice`: Precio actual por unidad en USD de mercado (actualizado dinámicamente o mediante el formulario de precios en Ajustes).
- *Nota*: Las unidades físicas se calculan analizando el histórico de transacciones asociadas al activo.

### D. Libro Mayor de Transacciones (`transactions`)
Cada registro representa un movimiento contable con soporte de doble contabilidad:
- `id`: Identificador único.
- `date`: Fecha de registro (`YYYY-MM-DD`).
- `type`: Tipo de operación:
  - `Saldo Inicial`: Transacción que inyecta capital de inicio a una cuenta.
  - `Ingreso Fijo` / `Ingreso Extra`: Entradas ordinarias/extraordinarias.
  - `Gasto Fijo` / `Gasto Variable`: Egresos corrientes.
  - `Inversión (Depósito)` / `Inversión (Retiro)`: Movimientos entre caja y activos.
  - `Crédito (Pago)`: Amortización de tarjetas o préstamos.
  - `Transferencia`: Traspaso de fondos entre cuentas propias.
- `cat`: Categoría del movimiento (o el Ticker del activo si es inversión, o la cuenta destino si es transferencia).
- `desc`: Descripción del concepto.
- `currency`: Divisa del monto (`COP`, `USD`, `Unidades` para compras de activos físicos).
- `amount`: Valor numérico (representa dinero o unidades físicas de activos).
- `acc`: Cuenta de origen (o bróker de inversión).
- `price`: *(Opcional)* Precio unitario en USD al momento del registro (bloqueado para transacciones en `Unidades` para fijar el costo histórico de adquisición).

### E. Deudas y Tarjetas (`debts`)
- `name`: Nombre único de la deuda (ej: *Tarjeta Visa*, *Crédito Hipotecario*).
- `type`: `Tarjeta de Crédito` o `Préstamo con Interés`.
- `currency`: Moneda de la obligación (`COP`, `USD`).
- `limit`: Cupo límite (para tarjetas) o monto inicial prestado (para préstamos).
- `rate`: Tasa de interés efectiva anual (% E.A., para préstamos).
- `installment`: Valor de la cuota mensual fija (para préstamos).

---

## 🧮 4. Motor Financiero y Reglas de Negocio

### A. Saldo Disponible en Cuentas y Desglose Bróker
El saldo real se calcula de forma acumulativa y secuencial:
$$\text{Saldo Disponible} = \sum \text{Inflows} - \sum \text{Outflows}$$

Para cuentas Bróker (donde existen activos de inversión), el Dashboard muestra de forma transparente el desglose:
- **Efectivo disponible (`Efec`)**: Dinero líquido restante dentro del bróker para operar.
- **Activos (`Activ`)**: Ponderación a precio de mercado actual de las unidades acumuladas de todos los activos vinculados a esa cuenta.
- **Saldo Total**: Suma exacta del Efectivo Líquido + Valoración actual de los activos.

### B. Consistencia Contable y Costo Bloqueado
Al registrar una inversión en **`Unidades`**:
1. Se deduce de la caja del bróker un monto igual a: $\text{Cantidad} \times \text{Precio del activo en ese instante}$.
2. Este precio se guarda bajo `t.price` en la transacción.
3. Si el precio actual de mercado del activo sube o baja posteriormente, la valoración del activo en el Dashboard flotará en tiempo real, pero el efectivo gastado en caja se mantiene **bloqueado al costo histórico original**, asegurando que los saldos bancarios reales no fluctúen con el mercado.

Si se registra una inversión en **`Divisa Estándar`** (ej: comprar $300 USD de BTC):
1. Se deduce exactamente el efectivo indicado ($300 USD).
2. Se calculan las unidades físicas adquiridas como: $\text{Unidades} = \frac{\text{Monto}}{\text{Precio Unitario del Activo}}$.

### C. Tarjetas de Crédito y Cupo Disponible
Para cuentas marcadas como `Tarjeta de Crédito`:
- **Deuda Pendiente**: Cupo consumido acumulado por transacciones de tipo `Gasto*` menos los pagos imputados mediante transacciones de tipo `Crédito (Pago)`.
- **Cupo Disponible**: Cupo límite total de la tarjeta menos la Deuda Pendiente.
- Las deudas de tarjetas actúan como pasivos en el cálculo consolidado del Patrimonio Neto.

### D. Amortización Compuesta de Créditos
Para préstamos con interés, el saldo insoluto restante se rige por la fórmula de saldo compuesto:
$$\text{Saldo Pendiente} = \max\left(0, P_0 (1 + r)^n - M \left[ \frac{(1 + r)^n - 1}{r} \right]\right)$$

*Donde:*
- $P_0$ = Monto Inicial Prestado.
- $r$ = Tasa de interés mensual (= Tasa Anual % / 12).
- $M$ = Valor de la cuota mensual fija.
- $n$ = Número de cuotas amortizadas (equivalente a la cantidad de transacciones de tipo `Crédito (Pago)` asociadas a dicho préstamo).

### E. Presupuestos Históricos Mensuales
- Los límites se configuran por mes y año (`YYYY-MM`).
- Al cambiar de mes, el sistema hereda automáticamente los límites del mes anterior para evitar reconfiguraciones molestas, permitiendo modificaciones independientes.
- **Alertas de consumo**:
  - Alerta preventiva (Amarilla): Si el gasto de la categoría alcanza el 90% del presupuesto.
  - Alerta crítica (Roja): Si el gasto supera el 100% del límite establecido.

---

## 🚀 5. Funcionalidades Web y Automatizaciones

1. **Importador de Extractos Bancarios**:
   * Carga de archivos CSV bancarios con mapeo inteligente de columnas y detección automática de categorías mediante palabras clave en la descripción del comercio.
2. **Escáner de Recibos con OCR Local**:
   * Permite subir fotos de tiquets o facturas de compra. Un motor simulado extrae el comercio, fecha y monto final para autocompletar el formulario de registro de transacciones.
3. **Puntos de Restauración Locales (Snapshots)**:
   * Almacenamiento automático del estado de la base de datos antes de operaciones críticas (como adición/eliminación de cuentas y activos) permitiendo revertir y recuperar configuraciones con un solo clic.
