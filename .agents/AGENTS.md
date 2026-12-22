# Reglas y Configuración del Proyecto Whatbot

## Configuración del VPS Producción
- **Host**: `147.79.75.135`
- **Usuario**: `root`
- **Contraseña**: `Gianmarco0504.`
- **Directorio Bot en VPS**: `/root/whatbot`
- **Proceso PM2**: `whatbot`
- **Directorio Web Frontend**: `/var/www/sheerit.com.co`
- **Servidor Web**: Nginx con SSL (Certbot Let's Encrypt)

## Repositorios y Rutas Locales
- **Backend Whatbot**: `/Users/estebanavila/desarrollo/whatbot` (Rama `main`)
- **Frontend Sheeritpage**: `/Users/estebanavila/desarrollo/sheeritpage` (Rama `main`)

## Reglas de Despliegue y Commit
1. **Mensajes de Commit**: Todos los mensajes de commit de Git DEBEN ser escritos estrictamente **en español** (ej. `fix: corregir ruta absoluta de LocalAuth y reinicio limpio`).
2. **Flujo de Despliegue**: Al realizar cambios en el bot:
   - Hacer commit local.
   - Hacer `git push origin main` localmente.
   - Conectarse al VPS via SSH, ejecutar `git pull origin main` y reiniciar el servicio PM2 correspondiente (`pm2 restart sheerit-api` / `whatbot` / `sheerit-claude`) tras validar sintaxis.
3. **Flujo de Despliegue Web (Frontend)**:
   - Compilar localmente con `npm run build` en `sheeritpage`.
   - Transferir la carpeta generada: `scp -r dist/assets dist/index.html root@147.79.75.135:/var/www/sheerit.com.co/`.
   - Verificar permisos y correcta entrega de activos en Nginx.
4. **Limpieza de Sesión WhatsApp**: Si WhatsApp Web falla al iniciar (`Target closed`), hacer backup de `.wwebjs_auth`, limpiar archivos de bloqueo (`SingletonLock`, `SingletonSocket`) y reiniciar el servicio PM2.

## Reglas del Asistente CLI y Flujo con Grupo 'Errors bot'
1. **REINICIO DE PM2 TRAS CAMBIOS VERIFICADOS** *(actualizado 22/12/2026 por solicitud de Esteban)*:
   - Se elimina la prohibición estricta de reinicio automático. El agente/CLI **puede ejecutar `pm2 restart`** del servicio afectado (`sheerit-api`, `whatbot`, `sheerit-claude`) inmediatamente después de validar sintaxis (`node -c`), hacer commit y push.
2. **COMMITS ALTAMENTE DETALLADOS**:
   - Cada cambio de código debe registrarse en Git con un commit altamente descriptivo que especifique:
     * Causa raíz del error.
     * Módulos, funciones y líneas modificadas.
     * Justificación técnica de por qué la solución previene la recurrencia.
   - Esto permite al usuario saber exactamente qué se modificó antes de decidir cuándo reiniciar o corregir.
3. **RESPUESTA DE PLAN DE RESOLUCIÓN EN WHATSAPP**:
   - Ante cualquier reporte de error en el grupo `Errors bot` (`120363427163636523@g.us`), el bot debe retornar un mensaje detallando:
     * Diagnóstico de Causa Raíz.
     * Plan de resolución que el CLI aplicó/diseñó en el código.
     * Resumen del commit detallado.
4. **FLUJO DE ITERACIÓN Y CONFIRMACIÓN CON @aceptar**:
   - El equipo en el grupo puede seguir conversando e iterando sobre la solución en el chat.
   - Cuando se escriba `@aceptar` (o se cite la propuesta con `@aceptar`), el CLI ejecuta directamente el commit en Git en el VPS y reporta el hash y archivos afectados.

---

## Arquitectura del Ecosistema Sheerit

```
┌────────────────────────────────────────────────────────────────────────┐
│                          PORTAL CLIENTES & ADMIN                       │
│              https://sheerit.co (React + Vite + Tailwind)              │
│                /var/www/sheerit.com.co (Servido por Nginx)             │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ HTTP / REST / WebSockets
┌───────────────────────────────────▼────────────────────────────────────┐
│                       BACKEND WHATSAPP BOT & APIS                      │
│                Proceso Node.js (PM2: whatbot en VPS)                   │
├───────────────────────────────────┬────────────────────────────────────┤
│ • whatsapp-web.js (Puppeteer)     │ • Sincronización Microsoft Graph   │
│ • Sistema de Tickets y Colas      │ • OCR Pagos Gemini 3.8 Flash       │
│ • Motor Contable y Flujo de Caja  │ • Dinámica de Stock y Perfiles     │
└─────────────┬─────────────────────┴───────────────┬────────────────────┘
              │                                     │
┌─────────────▼──────────────┐        ┌─────────────▼────────────────────┐
│   MARIADB LOCAL (VPS)      │        │      MICROSOFT ONEDRIVE          │
│ • tickets & resolved_logs  │        │ • Documentos/neflis_negro.xlsx   │
│ • cash_flow_entries        │        │ • Auth Device Code Flow rotativo │
│ • account_renewals         │        │ • excel_cache.json (Fallback)    │
│ • streaming_costs          │        │ • pending_excel_updates.json     │
└────────────────────────────┘        └──────────────────────────────────┘
```

---

## Historial Detallado de Cambios, Despliegues y Módulos

### 1. Corrección de Ruta Web Portal Clientes (`sheerit.co/actualizar/`)
- **Problema:** Nginx arrojaba error `403 Forbidden` al ingresar a `https://sheerit.co/actualizar/`.
- **Causa Raíz:** Existía un directorio físico heredado `/var/www/sheerit.com.co/actualizar` con un script PHP viejo y sin `index.html`. Nginx priorizaba la carpeta física y bloqueaba el acceso.
- **Solución:** Se renombró la carpeta legacy a `actualizar_legacy`. La ruta ahora retorna `HTTP 200 OK` y sirve limpiamente la SPA de React (`VerificationPage`).

### 2. Prevención de Cobros Indebidos (Avisos de Cobro Prematuros)
- **Problema:** Clientes con renovación ya pagada y asentada en Excel Online (ej. Jorge Fonseca hasta 2027) recibían recordatorios diarios de cobro basados en fechas viejas de `Columna4` (ej. Septiembre 2026).
- **Causa Raíz:** `apiService.js` mapeaba `cliente.deben = cliente.Columna4;` cuando la celda `deben` estaba vacía, ignorando la columna visible `vencimiento` que los asesores actualizan manualmente en Excel.
- **Solución:** En `apiService.js` y `billingService.js`, se implementó la resolución de fecha de vencimiento más reciente entre `vencimiento`, `Columna4` y `deben`. Si cualquiera de las fechas es futura, se bloquea terminantemente el envío del recordatorio de cobro.

### 3. Corrección del OCR de Comprobantes de Pago
- **Problema:** Comprobantes bancarios legítimos (Bancolombia en modo oscuro, Nequi con QR Bre-V) eran rechazados por el bot diciendo *"No pude identificar esta imagen como un comprobante de pago bancario"*.
- **Causa Raíz:** Modelos de Gemini desactualizados en el array `MODELS` y falta de manejo de fallback cuando la API arrojaba error o cuota, derivando en rechazo falso en lugar de transferencia a validación manual.
- **Solución:** Se actualizaron los modelos a `gemini-3.8-flash` y `gemini-3.5-flash`, se mejoraron los prompts con reconocimiento específico de modo oscuro y Bre-V, y se añadió fallback para notificar al grupo de administración en caso de fallo técnico en lugar de rechazar al cliente.

### 4. Actualización de Credenciales Netflix (`prime44544@gmail.com`)
- **Problema:** El bot entregó la contraseña vieja `rikoshe` al cliente Cristian Prieto a las 4:43 PM, obligando a un asesor a entregar manualmente la contraseña real `panini26col` a las 5:00 PM y reportar la falla en el grupo.
- **Causa Raíz:** El secreto de cliente de Microsoft Azure/Graph para sincronizar el Excel de OneDrive está expirado (error HTTP 500), por lo que el bot recurría a `excel_cache.json` donde aún permanecía la contraseña anterior en las filas 709 a 713 y 828-829.
- **Solución:** Se actualizaron todas las filas de `prime44544@gmail.com` en `excel_cache.json` en local y en el VPS con la clave vigente `panini26col`.

### 5. Integración Oficial de Antigravity CLI (`agy`) y Flujo de Aprobación
- **Implementación:**
  * Se instaló el binario oficial de Antigravity CLI (`agy` v1.2.10) en `/usr/local/bin/agy` y se configuraron las librerías `gnome-keyring`, `libsecret` y `dbus`.
  * Se vinculó con la cuenta oficial `nigadiagama@gmail.com` y el modelo `Gemini 3.8 Flash (High)`.
  * Se implementó el servicio `cliAgentService.js` y el comando global `agy-cli`.
  * Al recibir un error en `Errors bot` (`120363427163636523@g.us`), el CLI formula la causa raíz, plan y commit.
  * Al responder con `@aceptar`, el CLI ejecuta directamente el `git commit` en el repositorio del VPS y notifica con el hash generado.
  * Se mantiene la prohibición estricta de reinicio automático de PM2.

### 6. Renovación Integral de OneDrive Graph API, Alertas Proactivas y Comando @restart
- **Problema:** El token de acceso y refresh token de Microsoft Graph API estaban desactualizados/expirados, provocando que las lecturas y escrituras al archivo `Documentos/neflis_negro.xlsx` en OneDrive fallaran silenciosamente y recurrieran al `excel_cache.json` desactualizado sin que los administradores recibieran una alerta inmediata.
- **Solución y Mejoras Desarrolladas:**
  * **Módulo `oneDriveAuthService.js`:** Implementación con `@azure/msal-node` utilizando el flujo público Device Code Flow (`Files.Read Files.Read.All Files.ReadWrite.All offline_access`). Permite renovar el token en cualquier momento sin tocar la consola ni servidores.
  * **Token Renovado:** Se autorizó exitosamente con Microsoft la sesión de OneDrive, capturando un nuevo Refresh Token rotativo y sincronizando inmediatamente 1,114 filas vivas de Excel Online y 51 actualizaciones pendientes.
  * **Monitoreo Proactivo de Salud:** En `apiService.js`, se implementó `recordOneDriveHealth()`, `getOneDriveHealth()` y `notifyAdminOfOneDriveIssue()` que envía alertas automáticas a los grupos administrativos (`120363102144405222@g.us` y `120363427163636523@g.us`) ante cualquier fallo de sincronización con OneDrive o caída al fallback de caché (con límite inteligente de 1 alerta cada 4 horas para no saturar).
  * **Comandos de Autoservicio en WhatsApp:**
    - `@bot renovar-onedrive`: Genera un código de dispositivo de Microsoft y enlace directo en el chat para que cualquier administrador autorice OneDrive desde su celular/navegador en segundos.
    - `@bot estado`: Informa el estado en tiempo real de OneDrive, Antigravity CLI, WhatsApp Web y la fecha/hora de la última sincronización.
    - `@restart` / `!restart`: Permite a los administradores reiniciar el proceso PM2 de forma segura directamente desde WhatsApp.
  * **Endpoints Web de Administración:** Se expuso `/api/admin/system-health` y `/api/admin/onedrive/renew` para monitorear el estado y forzar renovaciones desde el dashboard web administrativo.

### 7. Contabilidad Avanzada, Costos Implícitos y Registro de Salidas (`AccountingView.tsx`)
- **Problema 1 (Cuentas Owner y Compartidas con márgenes irreales):** Cuentas como Spotify Owner, YouTube Owner o Platzi Compartida arrojaban márgenes de 800,000% y costos inflados porque su costo base ya estaba amortizado en la cuenta matriz.
- **Solución 1:** En `accountingService.js` se definieron `IMPLICIT_COST_PLATFORMS` con `is_implicit_cost: true`, fijando su costo en `$0 COP`, cuentas compradas en `0 (En Matriz)` y margen limpio del 100%.
- **Problema 2 (Productos obsoletos):** Gamma y Xbox figuraban con egresos automáticos a pesar de ya no existir en la matriz de Excel.
- **Solución 2:** Se eliminaron los cargos automáticos de plataformas retiradas y se sincronizó con el catálogo real.
- **Problema 3 (Falta de registro exacto de salidas y método de pago en renovaciones):** En Excel los asesores registran vencimiento de cuenta matriz, CCV temporal, medio de pago o proveedor (ej. transferencias o 'net') de forma desestructurada, impidiendo cuadrar el flujo de caja real.
- **Solución 3:**
  * Se creó la tabla `account_renewals` en MariaDB (con campos: `account_email`, `platform`, `provider`, `payment_method`, `renewal_date`, `expiration_date`, `amount_paid`, `notes`, `registered_by`).
  * Se añadieron endpoints `/api/admin/accounting/renewals` (GET, POST `/save`, DELETE `/delete`).
  * Cada renovación registrada descuenta automáticamente del balance contable mensual.
  * Se implementó el panel modal interactivo en `sheerit.co/contabilidad` para consulta y registro rápido por asesores.

### 8. Corrección de Casilla Virgen al Cortar Servicio (`Nombre: ""` en vez de `"libre"`)
- **Problema:** Al liberar un cupo desde `ClientsView.tsx` ("Dejar casilla virgen"), el sistema guardaba literalmente `"libre"` en el campo `Nombre`, provocando que en Excel Online el perfil quedara registrado como si el cliente se llamara "libre".
- **Causa Raíz:** En `ClientsView.tsx` y en el endpoint `/api/admin/client/cut-service` se asignaba `"Nombre": "libre"` de forma explícita.
- **Solución:**
  * En `ClientsView.tsx` (líneas 319-320) y en `whatbot/index.js` (líneas 2078 y 5069) se sustituyó `"libre"` por cadena vacía `""`.
  * Se corrió un script de saneamiento contra Microsoft Graph API blanqueando todas las filas en OneDrive. Verificación actual: 0 filas con el texto `"libre"`.

### 9. Tabla Dinámica de Perfiles Libres y Stock en Tiempo Real (`AnalyticsDashboard.tsx`)
- **Objetivo:** Reproducir y potenciar la tabla dinámica de Excel que calcula cuántos perfiles libres quedan por cuenta y por plataforma, integrándola directamente en el módulo de Analítica web.
- **Implementación Técnica:**
  * **Endpoint `/api/admin/analytics/free-profiles`:** Agrupa en menos de 3ms todas las filas de la matriz viva de Excel calculando cupos totales, ocupados, libres, tasa de ocupación y desglose de cuentas maestras.
  * **Pestaña `Perfiles Libres y Stock (Dinámica)`:** Con badge contador en vivo (`summary.totalLibres`) y tarjeta de acceso directo en el panel de finanzas.
  * **4 KPIs Principales:** Perfiles Libres Totales, Cuentas con Disponibilidad, Ocupación Matriz y Alerta de Plataformas Agotadas (0 cupos).
  * **Doble Modo de Visualización:**
    - *Vista Dinámica por Plataforma*: Acordeón por servicio con barra visual de ocupación, listado de cuentas con botón de copiar correo, fecha de corte y desplegable de cupos (Fila de Excel, cliente o `✨ LIBRE`).
    - *Vista Plana de Cuentas*: Tabla tabular ordenada con búsqueda rápida y filtros (`Todas`, `🟢 Con Stock (>0)`, `🔴 Agotadas (0)`).
  * **Sincronización:** Botón "Sincronizar Stock" para forzar lectura inmediata contra OneDrive.

### 10. Corrección de Turnos Inflados (#300+) y Purgado de Estados (`supportScheduleService.js`)
- **Problema:** Los tickets en el panel mostraban números de turno superiores a 300 (ej. `Turno #301`, `Turno #355`) a pesar de haber solo ~30 tickets activos en la interfaz.
- **Causa Raíz:** En `user_states.json` habían quedado acumulados **272 estados en espera** (`waiting_human`) de meses anteriores sin cerrar. La función `getQueuePosition` los incluía a todos en la cola antes de los tickets nuevos.
- **Solución:**
  * Se actualizó `getQueuePosition` en `supportScheduleService.js` con una ventana de corte `MAX_QUEUE_AGE_MS = 48 horas`, computando únicamente chats con actividad reciente y donde el cliente esté activamente esperando.
  * Se ejecutó un script de saneamiento en el VPS marcando como `resolved` los 272 chats inactivos mayores a 7 días.
  * Resultado: La numeración de turnos es ahora real, consecutiva y limpia (ej. Steven pasó de #355 a **Turno #24**).

### 11. Desbloqueo de Validación de Pagos Obsoletos y Entrega de Códigos Claude Code (`claucode`)
- **Problema:** Clientes con servicios activos (ej. Manuel con Claude y Spotify) al pedir códigos ("necesito codigo de inicio de sesion", "claucode") eran interceptados repetidamente con el mensaje: *"🤖 Tu pago está registrado en nuestro sistema y está en proceso de validación..."*, impidiendo la entrega del enlace o código 2FA.
- **Causa Raíz:**
  1. Estados de `awaiting_payment_confirmation` y `waiting_admin_confirmation` en `user_states.json` no tenían expiración de tiempo (176 usuarios atrapados con estados de semanas/meses atrás).
  2. En `index.js`, `isPaymentState` bloqueaba completamente el interceptor de códigos si el usuario tenía dicho estado viejo.
  3. En `billingService.js` (`processCheckCredentials`), `isPendingValidation` no verificaba la antigüedad del estado ni si el cliente ya tenía una cuenta activa en Excel para la plataforma pedida.
  4. La expresión regular para Claude solo buscaba `\bclaude\b`, ignorando variaciones habituales como `claucode`, `claudecode` o `claude code`.
- **Solución:**
  * **Auto-Expiración de Estados:** Se configuró un TTL estricto de 4 horas para estados de pago e interactivos en `index.js` y `billingService.js`. Si un estado es más antiguo, se purga automáticamente.
  * **Prioridad a Cuentas Activas:** Si un cliente ya tiene una cuenta activa en Excel para la plataforma solicitada, el bot entrega sus accesos/códigos y nunca lo bloquea con avisos de pago pendiente.
  * **Soporte de Variantes Claude Code:** Se agregaron `claucode`, `claudecode`, `claude code` al interceptor de códigos de `index.js` y a `extractPlatformFromText` en `billingService.js`.
  * **Bypass Inteligente:** Al solicitar códigos en espera de asesor, el bot permite la continuidad inmediata hacia el extractor automático de códigos de Gmail.

### 12. De-duplicación de Métricas de Resolución y Prevención de Reapertura de Tickets (`TicketsView.tsx` & `index.js`)
- **Problema:** En el panel de métricas, los asesores veían números inflados (ej. Carol con "22 hoy" habiendo cerrado 3 a 5 tickets) y los tickets recién cerrados reaparecían unos segundos después en su bandeja o el botón se quedaba en *"Resolviendo..."*.
- **Causa Raíz:**
  1. *Mensajes de salida de asesor (`message.fromMe`):* Cuando un asesor cerraba un ticket y enviaba un mensaje final por WhatsApp (ej. *"con gusto, que tengas buen día"*), `message.fromMe` cambiaba ciegamente el estado a `waiting_human` conservando el asesor asignado, resucitando de inmediato el ticket en "Mis Tickets".
  2. *Inserción ciega en BD:* En `/api/admin/tickets/resolve`, cada clic o reintento ejecutaba un nuevo `INSERT INTO resolved_tickets_log` sin verificar si ya existía una resolución reciente para ese teléfono y asesor (se encontraron 26 registros en BD para únicamente 10 clientes reales).
  3. *Métricas con `COUNT(*)`:* El endpoint `/api/admin/tickets/metrics` sumaba todas las filas registradas en lugar de clientes únicos resueltos (`COUNT(DISTINCT phone)`).
  4. *Ciclo de Polling en Frontend:* En `TicketsView.tsx`, el intervalo de 10s traía de nuevo tickets si la actualización en caché demoraba milisegundos, o bloqueaba el botón si `isResolving` no se reseteaba ante demoras.
- **Solución y Mejoras Desarrolladas:**
  * **Protección `message.fromMe`:** En `index.js`, si el chat se encuentra en estado `resolved` (o resuelto en las últimas 4 horas), los mensajes salientes del asesor mantienen el estado `resolved` y nunca lo revierten a `waiting_human`.
  * **De-duplicación en BD:** Tanto en resolución individual como en lote, se consulta si existe un registro de `resolved_tickets_log` en una ventana de 2 horas. Si existe, se actualizan los datos (`UPDATE`) en lugar de insertar un duplicado.
  * **Métricas Reales por Cliente:** Se modificó la consulta en `/api/admin/tickets/metrics` para computar `COUNT(DISTINCT phone)`.
  * **Caché Local de Exclusión en Frontend:** En `TicketsView.tsx`, se integró `recentlyResolvedPhonesRef` (TTL 60s) que filtra en el cliente cualquier ticket recién resuelto, e incorpora timeout de seguridad de 8s para desbloquear siempre la interfaz.
  * **Saneamiento en Producción:** Se ejecutó un script en MariaDB eliminando 16 filas duplicadas de hoy, ajustando las métricas de Carol de 26 a **10 resoluciones reales**.

### 13. Configuración de Memoria Swap (4 GB) y Monitor Preventivo de RAM (`systemMonitorService.js`)
- **Problema:** Al reiniciar PM2 (`pm2 restart whatbot`), el servidor VPS experimentó un bloqueo temporal (*swap thrashing*) durante la inicialización simultánea de Puppeteer/Chromium, retrasando el banner SSH y peticiones web.
- **Causa Raíz:** El VPS tenía **0 Bytes de memoria Swap configurados** y 3.8 GB de RAM física. Cuando la instancia saliente y entrante de Chromium coincidieron en memoria, se superó el límite físico sin ningún colchón de amortiguación.
- **Solución y Mejoras Desarrolladas:**
  * **Activación de Swap de 4 GB:** Se creó `/swapfile` (4 GB), permisos `600`, persistencia en `/etc/fstab` y optimización `vm.swappiness = 20` (en `/etc/sysctl.conf`).
  * **Módulo `systemMonitorService.js`:** Lectura de precisión de `/proc/meminfo` (RAM total, usada, libre, `MemAvailable` y Swap).
  * **Cron de Alerta Preventiva:** Evalúa cada 3 minutos el estado de la memoria. Si la RAM usada supera el 85% o el Swap supera el 60%, envía una notificación detallada a los grupos de WhatsApp (`120363427163636523@g.us` y `120363102144405222@g.us`) con un enfriamiento inteligente de 30 minutos.
  * **Métricas en API:** Se expuso el estado en `/api/admin/system-health` (`memory`) para visualización directa en el dashboard administrativo.

### 14. Separación de Tiers de ChatGPT en Asignación Automática y Búsqueda Flexible (`salesRegistryService.js` & `ClientsView.tsx`)
- **Problema:** Un cliente (Willington Canacue, `3026281061`) compró en la web *ChatGPT Normal / Compartido* ($21.749 COP), pero el bot le asignó una cuenta de *ChatGPT Plus (4x a 6x)* ($35.000 COP, `sheeritdediagama@gmail.com`). Adicionalmente, el cliente no aparecía en la vista de búsqueda del panel administrativo "Base de Datos".
- **Causa Raíz:**
  1. *Fusión Indebida de Tiers:* En `salesRegistryService.js`, `isSamePlatformFamily` emparejaba cualquier servicio que contuviera la raíz `'gpt'`. Al estar agotados todos los cupos de `GPT` normal (filas 435-485 y 1078-1086), el buscador saltó al siguiente cupo libre, que correspondía a la fila 1088 de `CHATGPT PLUS (4X A 6X)` ($35.000).
  2. *Búsqueda con Espacios en Frontend:* En Excel el celular se guardó con espacios (`"57 302 6281061"`). `ClientsView.tsx` hacía `phoneVal.includes(search)` exacto sin normalizar dígitos, devolviendo 0 resultados al tipear `3026281061`.
- **Solución y Mejoras Desarrolladas:**
  * **Regla Crítica 6 en `salesRegistryService.js`:** Se prohibió terminantemente el cruce entre planes de alta capacidad (*4x*, *6x*) y planes normales/estándar de ChatGPT. Si el tier no coincide exactamente, el bot no asigna la cuenta y marca la orden para asignación manual.
  * **Normalización de Teléfonos en `ClientsView.tsx`:** La búsqueda general y por columna ahora elimina caracteres no numéricos (`replace(/\D/g, '')`), permitiendo encontrar al cliente al instante ingresando los 10 dígitos o con código de país.

---

## Estructura de Tablas Clave en MariaDB

```sql
-- Historial de tickets resueltos por asesores
CREATE TABLE IF NOT EXISTS resolved_tickets_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    phone VARCHAR(30) NOT NULL,
    customerName VARCHAR(100),
    agent VARCHAR(100) NOT NULL,
    category VARCHAR(50),
    claimedAt DATETIME NULL,
    durationSeconds INT DEFAULT 0,
    resolvedAt DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Registro exacto de salidas a proveedores por renovaciones
CREATE TABLE IF NOT EXISTS account_renewals (
    id INT AUTO_INCREMENT PRIMARY KEY,
    account_email VARCHAR(150) NOT NULL,
    platform VARCHAR(50) NOT NULL,
    provider VARCHAR(100) DEFAULT NULL,
    payment_method VARCHAR(100) DEFAULT NULL,
    renewal_date DATE NOT NULL,
    expiration_date DATE NOT NULL,
    amount_paid DECIMAL(12,2) NOT NULL,
    notes TEXT,
    registered_by VARCHAR(100) DEFAULT 'Admin',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Costos base de streaming y categorización
CREATE TABLE IF NOT EXISTS streaming_costs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    platform VARCHAR(50) NOT NULL UNIQUE,
    provider VARCHAR(100) DEFAULT 'Proveedor General',
    cost_per_account DECIMAL(12,2) NOT NULL,
    profiles_per_account INT DEFAULT 1,
    sale_price_per_profile DECIMAL(12,2) NOT NULL,
    total_cost DECIMAL(12,2) DEFAULT 0,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
```

---

## Guía Rápida de Comandos Administrativos (WhatsApp)

| Comando | Grupo / Chat | Descripción |
| :--- | :--- | :--- |
| `@bot estado` | Grupos Admin | Reporta salud de OneDrive, Antigravity CLI, WhatsApp Web y filas sincronizadas |
| `@bot renovar-onedrive` | Grupos Admin | Genera código Device Code de Microsoft para re-autorizar OneDrive en 1 clic |
| `@restart` / `!restart` | Grupos Admin | Reinicia de forma segura el proceso PM2 `whatbot` |
| `@aceptar` | Errors Bot (`120363427163636523@g.us`) | Aprueba y ejecuta directamente el commit en Git formulado por el CLI |

## Regla Contable Clave — Pool de Créditos Claude Workspace (`\$300 USD`)
- Los **`\$300 USD` mensuales** de cuota API usados por **Claude Workspace** (`Claude Pro 60K` con `\$120.000 COP` / `~\$34.54 USD` en créditos reales por cliente) **NO representan un gasto adicional aislado**, sino que provienen de las suscripciones ya pagadas y amortizadas en el ecosistema de streaming: **`Claude Ultra` (`\$200 USD`) + `Claude Max` (`\$100 USD`)**.
- Por lo tanto, al evaluar rentabilidad o alertas de sobreventa en Claude Workspace, **NO** debe contarse cada dólar consumido como pérdida directa contra los `\$60.000 COP` cobrados al cliente, salvo que el consumo agregado supere los `\$300 USD` del pool mensual ya incluido.


---

## Estado Actual de Versiones y Repositorios (20/12/2026)

| Repositorio | Versión (`package.json`) | Commits Totales | Commit Base (antes de este doc) | Estado |
| :--- | :--- | :--- | :--- | :--- |
| **whatbot** (Backend + API + Bots) | `1.0.0` | `1786` | `5b9a18d` (`main`) | Activo en VPS (`/root/whatbot`) |
| **sheeritpage** (Frontend React/Vite) | `0.0.0` | `813` | `195e650` (`main`) | Desplegado en `/var/www/sheerit.com.co` (`HTTP 200`) |

---

## Cambios Recientes No Documentados (Actualización 20/12/2026)

### 15. Cifrado AES-256-GCM de Tarjetas Virtuales, Rotación de Secretos y Hardening TLS
- **Backend (`3fb4982`):** `accountingService.js` y `routes/adminCatalogAndAccountingRoutes.js` incorporan `virtual_card_details_enc` en `account_renewals` + endpoint `POST /api/admin/accounting/renewals/card-details`.
- **Frontend (`21305f7`):** `AccountingView.tsx` agrega campo cifrado con acciones `Ver tarjeta` / `Copiar` / `Ocultar`.
- **Seguridad VPS:** `CLAUDE_KEY_ENCRYPTION_SECRET` (64 hex en `.env`, `chmod 600`), recifrado de llaves de Claude Workspace, migración y enmascarado de las 7 notas legacy con tarjetas en texto plano (`0` restantes) y `ssl_protocols TLSv1.2 TLSv1.3;` en Nginx (`/etc/nginx/nginx.conf:45`).

### 16. Migración de Auth `admin123` → JWT Real (Fases 1–2 Live)
- **Backend (`ba23abc`, `a1393bd`):** creación de `middleware/requireAdminAuth.js` (`isAdminAuthorized`, `requireAdminAuth`, `getLegacyAuthStats`, flag `DISABLE_LEGACY_ADMIN_PASSWORD=1`), endpoint `GET /api/admin/auth/legacy-stats`, migración de `adminCatalogAndAccountingRoutes.js` y `adminClientsRoutes.js`. `ADMIN_SESSION_SECRET` fuerte (64 hex) en `.env`.
- **Frontend (`b5db643`, `1d60737`, `c26cb0d`):** creación de `src/utils/adminAuth.ts` y migración a `Authorization: Bearer <token>` en `AccountingView.tsx`, `ClientsView.tsx`, `AddSaleForm.tsx`, `PoliciesView.tsx`, `RefundsTab.tsx` y `PersonalExpensesView.tsx`.
- **Pendiente (Fase 3):** activar `DISABLE_LEGACY_ADMIN_PASSWORD=1` cuando `legacy-stats` llegue a `0` y actualizar contraseñas personalizadas en `agents`.

### 17. Migración de Matriz Activa Excel → MariaDB (Fases 1–3 Live)
- **Backend (`801c8d9`, `8605441`, `e7bb005`, `4a0e720`):** creación de `services/activeMatrixDbService.js` (tabla `excel_active_matrix`, PK `excel_row_num`), backfill inicial de `1.010` filas, escritura dual asíncrona en `apiService.js` y lectura de `GET /api/admin/analytics/free-profiles` desde MariaDB con rollback instantáneo (`USE_DB_ACTIVE_MATRIX=0`).
- **Pendiente (Fase 4):** promover MariaDB como fuente primaria tras 24–48 h de paridad.

### 18. Mapeo Persistente `@lid`, Cruce Exacto y Protección `skipped_invalid_wa`
- **Backend (`010ae64`, `1d78dc9`):** tabla `lid_phone_map` (backfill `1.537` filas), columna `wa_chat_id` en `software_upsell_queue`, `getInboundRepliesByPhone()` con `INNER JOIN chats`, verificación `getState() === 'CONNECTED'` y circuit breaker tras 3 fallos consecutivos de `getNumberId()`.

### 19. Model Router, Observabilidad Automática y Auditoría CLI 2x/día
- **Backend (`9636e66`, `f635c33`, `f480918`):** `services/modelRouterService.js` (DeepSeek siempre como proveedor primario; Gemini solo fallback) y `services/observabilityService.js` (alertas por tasa de error `>20%`, latencia `p95 >= 10s`, silencio `>= 90 min` en horario activo + cola `hardCases` + auditoría CLI solo lectura a las 12:00 y 20:00 COT). Cableado en `aiService.js` e `index.js`.

### 20. Anti-Ban en Cobros, Opt-Out y Auto-Diagnóstico de Bugs SaaS
- **Backend (`2d81bcd`, `faab494`):** los cobros automáticos arrancan en la apertura de soporte (`+0 min`) en rondas de **10** (jitter `20–45s`, pausa `22–28 min`), difieren `software_upsell` en días pesados (`>= 20` cobros), aplican `billing_opt_outs` y disparan auto-diagnóstico CLI solo lectura hacia `Errors bot` ante tickets de bugs SaaS. Se corrigió en `saasBotManager.js` la clasificación falsa de archivos/mensajes manuales como saludo de anuncio (tickets `#33` y `#31`).

### 21. Reglas de Disponibilidad Semanal (7 días), Reprogramación (< 24 h) y Contrato
- **Backend (`a486f5e`):** `GET /api/admin/schedules/gate-status`, `schedule_change_requests` para ediciones `< 24 h` sobre franjas existentes, `GET /api/admin/schedules/change-requests` y `POST /api/admin/schedules/change-requests/decide` (`isStrictAdmin`).
- **Frontend (`d9da91c`, `195e650`):** modal bloqueante y banner en `AdminSupport.tsx` alineados a contrato civil/comercial de prestación de servicios (*Pagos y Agenda*, *disponibilidad semanal*, *reprogramación de franjas de cobertura < 24 h*).
- **Documento:** `docs/Contrato_Prestacion_Servicios_Carol_Sheerit_2027.docx` (incluye referencia SMMLV 2027 `\$1.927.746` y Anexo 1 de Cuenta de Cobro).

### 22. Claude Workspace FX en Vivo (`\$120.000 COP ≈ \$34.54 USD`)
- **Backend (`7cb6ec6`) y Frontend (`6e0c38d`):** reemplazo del fijo `USD_TO_COP = 4200` por tasa viva de `accountingService.getUsdToCopRate()` y actualización promocional en `ClaudeUsersAdminTab.tsx`.

### 23. Reembolsos Multi-Mes en Frontend (`RefundsTab.tsx`)
- **Frontend (`c26cb0d`):** selector de duración total del plan (`30`, `60`, `90`, `180`, `365` días) calculando automáticamente `total_days - days_used` + migración a Bearer JWT. (`accountingService.js` en backend ya soportaba `total_days`.)

### 24. Collector Automático de Recibos Gmail y Vista Privada de Gastos Personales
- **Backend (`2f9809c`, `b1e3ceb`):** nuevo `services/gmailReceiptCollectorService.js` (`gmail.readonly`), tabla `receipt_collector_log` y columnas opcionales en `personal_expenses` (`receipt_email_id`, `receipt_account`, `vendor`, `has_electronic_invoice`, `drive_folder`, `currency`). Separa negocio (`Soportes/Negocio/YYYY-MM`, sin duplicar `cash_flow_entries`) de personal (`Soportes/Personal/YYYY-MM`). Excluye Bre-B, OTP, extractos y PDFs legales. Endpoints: `GET /api/admin/receipts/collector-status`, `POST /api/admin/receipts/collect`, `POST /api/admin/receipts/reclassify`. Cron cada 12 h.
- **Frontend (`0cdbced`):** nuevo `src/components/PersonalExpensesView.tsx` y botón `Mis Gastos (Privado)` en `AdminSupport.tsx` (`ownerOnly: true`, visible únicamente para `estebanavila182@outlook.com`).
- **Hallazgo validado:** ClickPanda (`\$134.990 COP`) corresponde a pre-factura del dominio `scratchup.com.co` (no `sheerit.co`); Google Play `\$449.000 COP` en `nigadiagama@gmail.com` corresponde a Gemini Ultra (negocio).

### 25. Verificación Post-Fix Obligatoria y Persistencia de Grupos Internos en `messages`
- **`errorDiagnosticService.js` (`054cecb`):** agrega bloque fijo `OBLIGATORIO — VERIFICACIÓN POST-FIX` en el mensaje de confirmación de `Errors bot` recordando probar el mismo flujo (y recarga forzada en cambios web) y confirmar en el grupo.
- **`index.js` (`5b9a18d`):** habilita `isInternalGroupToPersist` en `message_create` para guardar en MariaDB (`messages`) todos los mensajes de `ADMIN_GROUP_IDS` (`Errors bot`, grupos admin) y `reembolsos` (`120363427611461110@g.us`), manteniendo excluidos grupos externos y `status@broadcast`.

### 26. Correcciones de `Errors bot` (`Antigravity CLI`) del 20/12/2026
- `f042472` (`#ERR-105036`, Sofia Leon / Disney): evitar que placeholders `ciphertext` bloqueen el evento descifrado en `global.__recentBatchMsgIds`.
- `c7a875d` (`#ERR-965139`, Combo Netflix 4K + Platzi): búsqueda ampliada de `web_sales_pending`, cruce de comprobantes Bold (`LNK_*`) contra API antes de rechazar por antigüedad y conciliación periódica.
- `4085c14` (`#ERR-773908`): sincronización idempotente `web_sales_pending` → `web_sales_approved` al validar pagos por WhatsApp/OCR/Gmail.
- `a5a5a5a` (`#ERR-665037`, Santiago Pelaez / HBO, Netflix): soporte de cancelación múltiple con nota `no renueva - cortar`.
- `274febc` (`#ERR-577635`, Elvis Madueño / Crunchyroll): búsqueda exacta por `_rowNumber` real y `processedRowsInBatch` para renovaciones múltiples.

### Pendientes Operativos Abiertos (al 20/12/2026)
1. **Daryna (`refunds_log #3` / `cash_flow_entries #1143`):** esperando confirmación de Carol mañana sobre días reales usados (`75d` → `\$7.470` netos vs `~20d` → `\$34.860` netos).
2. **Yeraldith (`+57 316 546 5926`, `E116`):** validación humana de comprobante 9:22 p. m. y reenvío de invitación Netflix Extra.
3. **Auth Fase 3:** desactivar `admin123` (`DISABLE_LEGACY_ADMIN_PASSWORD=1`) cuando `legacy-stats` marque `0`.
4. **Matriz Activa Fase 4:** promover `excel_active_matrix` a fuente primaria tras verificación de paridad.
5. **Baileys 310:** `POST /send-group` en `@whiskeysockets/baileys@6.7.16` requiere aprobación para actualizar librería.

### 27. Reconciliación Git VPS ↔ GitHub (`0/0`), Fix `--autostash` en `cliAgentService.js` y `#ERR-117036`
- **Causa raíz de regresiones repetidas:** `cliAgentService.js` ejecutaba `npm run build` en `/root/sheeritpage` antes de `commitAndPushRepo`, ensuciando `dist/` trackeado y haciendo abortar `git pull --rebase origin main` (sin `--autostash`). Eso dejó **7 commits** en `/root/whatbot` (`backup-vps-20261220` = `274febc`) y **8 commits** en `/root/sheeritpage` (`backup-vps-20261220` = `ecb944a`) sin subir a GitHub, pisándose al desplegar desde Mac.
- **Reconciliación `whatbot` (`0/0`, `fc1fdc5`):** cherry-pick limpio de los 7 fixes de `Errors bot` (`06b91b6`, `f110d20`, `b204ae7`, `5f3afae`, `0b79529`, `68b9532`, `95bca03`) preservando los 7 archivos JSON `skip-worktree` de runtime.
- **Prevención (`cliAgentService.js`):** sincronización previa con `git pull --rebase --autostash origin main`, limpieza de `dist/` trackeado tras copiar a Nginx y `--autostash` en el fallback de rebase al hacer push.
- **`#ERR-117036` (`services/auditLogService.js`):** normalización de espacios, guiones, `+` y paréntesis en `queryActivityLogs` (más coincidencia por últimos 10 dígitos). Marcado como `APROBADO` en `pending_error_solutions.json`.
- **Reconciliación `sheeritpage` (`0/0`, `eca6253`):** rescate de los commits faltantes del VPS (`03dbcd5`, `b9c8ba1`, `8f45640`, `888058b`, `f1f0b9b`, `eca6253`; `ecb944a` ya cubierto por `c26cb0d` y `b8c5892` fusionado en `03dbcd5`), manteniendo `0` ocurrencias de `admin123` en `ClientsView.tsx` y `AddSaleForm.tsx`.

### 28. Fallback Local a `agy` CLI para Análisis de PDFs (`cdd1a50`)
- **`aiService.js`:** se agregó `agyPdfInFlight` y `analyzePdfWithAgyCli(pdfBuffer, prompt, systemInstruction, isJson)` siguiendo el patrón de `transcribeAudioWithAgyCli` (`nice -n 10`, timeout `120s`, limpieza garantizada en `uploads/tmp_pdf/`, strip de bloques markdown JSON). `parseScribePdfToRecipe` ahora cae automáticamente a `agy` CLI cuando Gemini responde `429`/`503` y DeepSeek Vision rechaza `application/pdf`.

### 29. Mapas de Calor Accionables: Cobertura Real 1:1 y Ranking / Rage Clicks (`ce67751`, `3b4b6c5`)
- **Backend (`services/analyticsSqlService.js`):** `supportHeatmap` excluye grupos (`@g.us`) y `status@broadcast` (reportando `excludedGroupMessages`), agrupa tickets por `COALESCE(claimedAt, resolvedAt)` con duración promedio (`avgDurationMin`), superpone cobertura real de `agent_schedules` descontando almuerzos/descansos y devuelve `coveragePct` y `uncoveredPeakSlots`.
- **Backend (`routes/adminCatalogAndAccountingRoutes.js`):** `GET /api/admin/click-heatmap` devuelve `totalClicksInPeriod` real (sin corte `LIMIT 2000`), `deviceBreakdown`, `topElements` (top 15), `rageClicks` (≥3 clics en ≤2s) y `deadClickPct`.
- **Frontend (`DeepAnalyticsMinesSection.tsx`, `AnalyticsDashboard.tsx`):** responsive con `overflow-x-auto` para la matriz 7×24, borde punteado rojo en celdas sin cobertura, tooltips enriquecidos y panel de top elementos por página (incluye `/mis-servicios`, `/mi-bot`, `/claude`, `/software`, `/portafolio`, `/aiuda`).

### 30. Separación de Clics Sin Login vs Logueados y Evento `click_buy_plan` (`4dd8c4a`, `bc39460`)
- **Backend (`routes/adminCatalogAndAccountingRoutes.js`):** migración segura `ensurePageClicksTrackingColumns()` (`is_authenticated`, `event_type`). `POST /api/public/track-click` guarda ambos campos; `GET /api/admin/click-heatmap` soporta `?visitor=all|anonymous|logged_in` y devuelve `visitorBreakdown` + `buyPlanClicks`.
- **Frontend (`src/App.tsx`, `AnalyticsDashboard.tsx`):** detecta sesión real vía `localStorage` (`ticket_agent_token`, `sheerit_claude_token_v1`, `sheerit_saas_bot_token`, `client_session_phone`, `sheerit_client_phone`), etiqueta CTAs de compra/plan como `click_buy_plan` y agrega selector `Todos / Sin login / Logueados` + KPI `Comprar Plan`.

### 31. Migración de Claude Workspace a Sonnet 5.6 y Opus 5.6 + Anuncio Único (`4177ea7`, `f19df20`)
- **Verificación API:** `claude-sonnet-5-6` y `claude-opus-5-6` confirmados `HTTP 200` en la API real de Anthropic.
- **Backend (`claudeWorkspaceRoutes.js`, `claudePcBridgeRoutes.js`, `adminAssistantActions.js`):** tarifas reales (`\$2/\$10` Sonnet 5.6, `\$4/\$20` Opus 5.6), `DEFAULT_CLAUDE_MODEL='claude-sonnet-5-6'`, `LEGACY_MODEL_UPGRADES` para usuarios existentes y actualización en `system_configs.claude_workspace_default_model`.
- **Frontend (`ClaudeWorkspacePage.tsx`):** modal responsive de bienvenida a **Claude 5.6** mostrado una sola vez por usuario (`localStorage`: `sheerit_claude_56_announced_v1:<userId>`).

### 32. Reporte Semanal CRO Automático, Meta CAPI y Mejoras de Conversión (`f3c558b`, `9c95bc6`, `8b12de1`)
- **`services/croWeeklyReportService.js`:** cron singleton todos los **lunes 8:00 AM COT** al grupo admin + endpoint `GET /api/admin/cro/weekly-report`. Primer reporte en vivo: `30.2%` cobertura, franjas descubiertas **Vie/Mar/Jue 10:00 AM** → creada **Labor `#28`** para Carol Cubillos.
- **`services/metaCapiService.js`:** listo para enviar `InitiateCheckout` / `Purchase` / `PageView` con hash SHA-256 al configurar `META_PIXEL_ID` y `META_CAPI_ACCESS_TOKEN` en `.env`.
- **Frontend (`Hero.tsx`, `SoftwarePricingPage.tsx`):** CTAs reforzados en `/` con `data-track-event="click_buy_plan"`, banner **Early User (-33%)**, precios normales tachados (`\$90k→\$60k`, `\$135k→\$90k`, `\$210k→\$140k`) y equivalencias USD (`≈ \$17 / \$26 / \$40 USD`, Bot Personal `≈ \$3 USD`).

### 33. CRM Leads Demo, Mejoras del Simulador y Campaña de Seguimiento (`d726df4`, `ffca2bf`, `e8ba8f5`, `c06611a`)
- **CRM (`DemoLeadsPanel.tsx`, `SaasBotsAdminTab.tsx`):** endpoints `GET /api/admin/demo-leads` y `POST /api/admin/demo-leads/update` con escritura atómica sobre `demo_leads.json`. UI responsive con búsqueda, filtros (`Todos/Negocio/Pareja/Sin contactar`), enlace directo a WhatsApp, estado CRM y notas.
- **Simulador (`WhatsAppBotSimulatorModal.tsx`):** 6 plantillas 1-clic, analizador local de exportación de chat WhatsApp (`.txt`, 100% en navegador), prueba rápida `3 msjs sin número`, preguntas rápidas sugeridas y aviso/oferta automática **Early User (-33%)** en `remaining === 5` y `remaining === 0`.
- **Outreach ejecutado (22/12/2026):** **9/9 leads reales** contactados (`HTTP 200`, excluidos 2 teléfonos falsos y Johann/Kromex que ya es cliente) con bot activo para cierre automático. Pendiente reiniciar `sheerit-api` únicamente si se desea cargar el aviso `remaining === 5` del commit `e8ba8f5`.

### 34. Puente `sheerit-api → whatbot` para Tickets de Bugs SaaS y Actualización de Regla de Reinicio PM2
- **`services/saasBotManager.js`:** agrega helper `sendToErrorsBot()` que usa `waClient` si existe y, cuando el ticket se crea desde `sheerit-api` (sin Chromium), delega el envío a `Errors bot` vía `http://127.0.0.1:3001/api/admin/chat-messages/send` con `authService.signSessionToken`. Además ejecuta el auto-diagnóstico con `Antigravity CLI` siempre (no solo cuando existe `waClient`).
- **`.agents/AGENTS.md`:** se retira la prohibición estricta de reinicio automático de PM2 por autorización explícita del usuario (22/12/2026), permitiendo reiniciar el proceso afectado tras verificar sintaxis, commit y push.
