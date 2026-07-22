import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getDatabase, ref, set, push, onValue, remove } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

const firebaseConfig = {
    apiKey: "AIzaSyDdpDqCuHV3w8ysA5bQPgJH6rlQr-kxQzE",
    authDomain: "nomina-discomsa.firebaseapp.com",
    databaseURL: "https://nomina-discomsa-default-rtdb.firebaseio.com",
    projectId: "nomina-discomsa",
    storageBucket: "nomina-discomsa.firebasestorage.app",
    messagingSenderId: "229239862302",
    appId: "1:229239862302:web:2c3e4f05db373e6bf3ea0f"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

// PARÁMETROS FIJOS SOLICITADOS (NIVEL NASA)
const DIAS_TRABAJADOS_FIJOS = 12;
const SUELDO_BASE_QUINCENAL_DEFECTO = 9210.60;
const BONO_COMPENSACION_FIJO = 789.40;
const TSS_FIJA_PAGO_30 = 1016.11; // Deducción fija para la segunda quincena (Corte 30), usada como valor de respaldo

// CONFIGURACIÓN DE IMPUESTOS RD (EDITABLE DESDE EL ANEXO, PERSISTIDA EN FIREBASE)
let configImpuestosRD = {
    afp: 2.87,
    sfs: 3.04,
    infotep: 1,
    tssFijoQ2: TSS_FIJA_PAGO_30
};

let masterEmployees = [];
let payrollTransactions = [];
let vacacionesRegistros = [];
let licenciasRegistros = [];
let horasExtraRegistros = [];
let auditoriaRegistros = [];
let cacheUltimoCalculoLiquidacion = null;
let transaccionModalActiva = null;

document.addEventListener('DOMContentLoaded', () => {
    initApp();
});

// ANIMACIÓN DE CARGA / PROGRESS BAR DE ALTA PRECISIÓN (NASA STYLE)
function triggerProgressAnimation() {
    const bar = document.getElementById('global-loading-bar');
    if (!bar) return;
    bar.style.width = '0%';
    bar.style.opacity = '1';

    // Simula una carga de red acelerada
    setTimeout(() => { bar.style.width = '50%'; }, 50);
    setTimeout(() => { bar.style.width = '85%'; }, 250);
    setTimeout(() => {
        bar.style.width = '100%';
        setTimeout(() => { bar.style.opacity = '0'; }, 300);
    }, 600);
}

// CONTROL DE BOTONES CON ESTADO DE CARGA (SPINNER + BLOQUEO ANTI DOBLE-CLIC)
function setButtonLoading(btn, isLoading, loadingText) {
    if (!btn) return;
    if (isLoading) {
        if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
        btn.classList.add('btn-loading');
        btn.disabled = true;
        btn.innerHTML = `<span class="btn-spinner"></span> ${loadingText || 'Procesando...'}`;
    } else {
        btn.classList.remove('btn-loading');
        btn.disabled = false;
        if (btn.dataset.originalHtml) {
            btn.innerHTML = btn.dataset.originalHtml;
            delete btn.dataset.originalHtml;
        }
    }
}

/* ==========================================================================
   ANIMACIONES GUÍA: entrada orquestada, revelado en scroll y conteo numérico
   ========================================================================== */

// Hace aparecer el encabezado y el formulario principal en cascada al arrancar
function initBootCascade() {
    const items = [document.querySelector('.main-header'), document.querySelector('main.card')].filter(Boolean);
    items.forEach((el, i) => {
        el.classList.add('boot-cascade');
        el.style.animationDelay = `${0.05 + i * 0.12}s`;
    });
    // Reutiliza la cascada de campos del formulario para sugerir el orden de llenado
    document.querySelector('main.card')?.classList.add('animate-fade-in');
}

// Revela las secciones inferiores (transacciones y reportes) a medida que se llega a ellas
function initRevealOnScroll() {
    if (!('IntersectionObserver' in window)) return;
    const targets = [
        document.getElementById('btn-print-selected')?.closest('section.card'),
        document.getElementById('report-summary')?.closest('section.grid-2')
    ].filter(Boolean);

    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.add('in-view');
                observer.unobserve(entry.target);
            }
        });
    }, { threshold: 0.12 });

    targets.forEach(el => {
        el.classList.add('reveal-on-scroll');
        observer.observe(el);
    });
}

// Anima la transición numérica de un monto (efecto de conteo) sin alterar el formato final
function animateNumberCurrency(el, endValue, duration = 650) {
    if (!el) return;
    const target = Number(endValue) || 0;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        el.innerText = `RD$ ${target.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        return;
    }
    const startTime = performance.now();
    function step(now) {
        const progress = Math.min((now - startTime) / duration, 1);
        const eased = 1 - Math.pow(1 - progress, 3);
        const current = target * eased;
        el.innerText = `RD$ ${current.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        if (progress < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
}

/* ==========================================================================
   MODO OFFLINE REAL: CACHÉ LOCAL DE LECTURA + COLA DE ESCRITURAS PENDIENTES
   ========================================================================== */
const OFFLINE_QUEUE_KEY = 'discomsa_offline_queue';
const OFFLINE_CACHE_PREFIX = 'discomsa_cache_';

function guardarCacheLocal(clave, data) {
    try {
        localStorage.setItem(OFFLINE_CACHE_PREFIX + clave, JSON.stringify(data));
    } catch (e) {
        console.warn('No se pudo guardar caché local de', clave, e);
    }
}

function leerCacheLocal(clave) {
    try {
        const raw = localStorage.getItem(OFFLINE_CACHE_PREFIX + clave);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function leerColaOffline() {
    try {
        const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function encolarOperacionOffline(tipo, path, data) {
    const queue = leerColaOffline();
    queue.push({ tipo, path, data, ts: Date.now() });
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
    actualizarContadorPendientes();
}

function actualizarContadorPendientes() {
    const pendientes = leerColaOffline().length;
    const badge = document.getElementById('offline-pending-count');
    if (badge) {
        badge.innerText = pendientes > 0 ? `(${pendientes} cambio(s) pendiente(s) de sincronizar)` : '';
    }
}

// Wrappers seguros: si no hay red, encolan el cambio en localStorage en vez de fallar
function dbSetSafe(path, data) {
    if (!navigator.onLine) {
        encolarOperacionOffline('set', path, data);
        return Promise.resolve({ offline: true });
    }
    return set(ref(db, path), data).catch(err => {
        encolarOperacionOffline('set', path, data);
        return { offline: true, err };
    });
}

function dbPushSafe(path, data) {
    if (!navigator.onLine) {
        encolarOperacionOffline('push', path, data);
        return Promise.resolve({ offline: true });
    }
    const newRef = push(ref(db, path));
    return set(newRef, data).catch(err => {
        encolarOperacionOffline('push', path, data);
        return { offline: true, err };
    });
}

function dbRemoveSafe(path) {
    if (!navigator.onLine) {
        encolarOperacionOffline('remove', path, null);
        return Promise.resolve({ offline: true });
    }
    return remove(ref(db, path)).catch(err => {
        encolarOperacionOffline('remove', path, null);
        return { offline: true, err };
    });
}

// Reproduce la cola de cambios pendientes contra Firebase cuando regresa la conexión
function procesarColaOffline() {
    const queue = leerColaOffline();
    if (queue.length === 0) return;

    showNotification(`Reconectado. Sincronizando ${queue.length} cambio(s) pendiente(s)...`);

    const promesas = queue.map(item => {
        if (item.tipo === 'set') return set(ref(db, item.path), item.data);
        if (item.tipo === 'push') return set(push(ref(db, item.path)), item.data);
        if (item.tipo === 'remove') return remove(ref(db, item.path));
        return Promise.resolve();
    });

    Promise.allSettled(promesas).then(results => {
        const fallidos = results.filter(r => r.status === 'rejected').length;
        localStorage.removeItem(OFFLINE_QUEUE_KEY);
        actualizarContadorPendientes();
        actualizarBannerConexion();
        if (fallidos === 0) {
            showNotification(`✅ ${queue.length} cambio(s) sincronizados correctamente con Firebase.`);
            logAuditoria('Sincronización Offline', `${queue.length} cambio(s) aplicados tras reconexión`);
        } else {
            showNotification(`⚠️ ${fallidos} de ${queue.length} cambio(s) no se pudieron sincronizar. Revisa la bitácora.`, 'error');
        }
    });
}

// Banner visual de estado de conexión
function actualizarBannerConexion() {
    const banner = document.getElementById('offline-banner');
    const textoEl = document.getElementById('offline-banner-text');
    if (!banner) return;
    const pendientes = leerColaOffline().length;

    if (!navigator.onLine) {
        textoEl.innerText = 'Sin conexión — trabajando con datos en caché. Los cambios se sincronizarán al reconectar.';
        banner.classList.add('visible');
    } else if (pendientes > 0) {
        textoEl.innerText = 'Conectado, terminando de sincronizar cambios pendientes...';
        banner.classList.add('visible');
    } else {
        banner.classList.remove('visible');
    }
}

function inicializarControlDeConexion() {
    actualizarBannerConexion();
    actualizarContadorPendientes();
    window.addEventListener('online', () => {
        actualizarBannerConexion();
        procesarColaOffline();
    });
    window.addEventListener('offline', () => {
        actualizarBannerConexion();
        showNotification('Se perdió la conexión a internet. Puedes seguir trabajando: tus cambios se guardarán y sincronizarán automáticamente al reconectar.', 'error');
    });
}

// REGISTRO AUTOMÁTICO EN LA BITÁCORA DE AUDITORÍA (SIN SISTEMA DE USUARIOS: SOLO ACCIÓN + DETALLE)
function logAuditoria(accion, detalle) {
    const entry = {
        accion,
        detalle,
        timestamp: new Date().toLocaleString('es-DO'),
        ts: Date.now()
    };
    dbPushSafe('auditoria_discomsa', entry);
}

// Oculta el loader de arranque una vez la primera sincronización de datos concluye
let bootSyncFlags = { master: false, transactions: false };
function marcarBootListo(clave) {
    bootSyncFlags[clave] = true;
    if (bootSyncFlags.master && bootSyncFlags.transactions) {
        const loader = document.getElementById('app-boot-loader');
        if (loader) loader.classList.add('loaded');
    }
}

function initApp() {
    inicializarControlDeConexion();
    initBootCascade();
    initRevealOnScroll();
    document.getElementById('payroll-execution-form').addEventListener('submit', processQuincenalPayment);
    document.getElementById('master-employee-form').addEventListener('submit', saveMasterEmployee);

    // LISTENER DINÁMICO NASA PARA CONMUTAR EL RECUADRO DE SUELDO EDITABLE
    document.getElementById('master-income-type').addEventListener('change', function(e) {
        const wrapper = document.getElementById('wrapper-custom-salary');
        const input = document.getElementById('master-custom-salary');
        if (e.target.value === "Editable") {
            wrapper.classList.remove('hidden');
            input.setAttribute('required', 'true');
        } else {
            wrapper.classList.add('hidden');
            input.removeAttribute('required');
            input.value = "";
        }
    });

    // Listener de carga masiva de archivos CSV integrado de manera óptima
    document.getElementById('import-employee-file')?.addEventListener('change', function(e) {
        const file = e.target.files[0];
        if (!file) return;

        triggerProgressAnimation();
        const reader = new FileReader();
        reader.onload = function(evt) {
            const text = evt.target.result;
            const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
            if (lines.length < 2) {
                showNotification("El archivo CSV está vacío o no tiene el formato correcto.", "error");
                return;
            }

            const firstLine = lines[0];
            const separator = firstLine.includes(';') ? ';' : ',';
            const headers = firstLine.split(separator).map(h => h.replace(/["']/g, "").trim().toLowerCase());

            const idxCedula = headers.indexOf('cedula');
            const idxNombre = headers.indexOf('nombre');
            const idxCuenta = headers.indexOf('cuenta');
            const idxGrupo = headers.indexOf('grupo');
            const idxNss = headers.indexOf('nss');
            const idxSueldoNominal = headers.indexOf('sueldo_nominal');
            const idxSueldoBase = headers.indexOf('sueldo_base');
            const idxFechaIngreso = headers.indexOf('fecha_ingreso');

            if (idxCedula === -1 || idxNombre === -1 || idxCuenta === -1 || idxGrupo === -1) {
                showNotification("Formato inválido. Columnas requeridas: Cedula, Nombre, Cuenta, Grupo", "error");
                return;
            }

            let agregadosCount = 0;
            let erroresCount = 0;
            let duplicadosCount = 0;
            const cedulasExistentes = new Set(masterEmployees.map(x => x.cedula.trim().toLowerCase()));
            const cedulasEnEsteLote = new Set();

            for (let i = 1; i < lines.length; i++) {
                const columns = lines[i].split(separator).map(col => col.replace(/["']/g, "").trim());
                if (columns.length < headers.length) continue;

                const cedula = columns[idxCedula];
                const name = columns[idxNombre];
                const bankAccount = columns[idxCuenta];
                const payrollGroup = columns[idxGrupo];
                const nss = idxNss !== -1 ? columns[idxNss] : "0000000000";
                const sueldoNominal = idxSueldoNominal !== -1 ? (parseFloat(columns[idxSueldoNominal]) || "") : "";
                const sueldoBase = idxSueldoBase !== -1 ? (parseFloat(columns[idxSueldoBase]) || "") : "";
                const fechaIngreso = idxFechaIngreso !== -1 ? (columns[idxFechaIngreso] || "") : "";

                if (!cedula || !name) {
                    erroresCount++;
                    continue;
                }

                const cedulaNormalizada = cedula.trim().toLowerCase();
                if (cedulasExistentes.has(cedulaNormalizada) || cedulasEnEsteLote.has(cedulaNormalizada)) {
                    duplicadosCount++;
                    continue;
                }
                cedulasEnEsteLote.add(cedulaNormalizada);

                const nuevoEmpleado = {
                    cedula: cedula,
                    name: name,
                    nss: nss || "0000000000",
                    bankAccount: bankAccount || "000000000",
                    payrollGroup: payrollGroup || "Operaciones",
                    incomeType: "Fijo",
                    customSalary: "",
                    sueldoNominal: sueldoNominal,
                    sueldoBase: sueldoBase,
                    fechaIngreso: fechaIngreso
                };

                const dbRef = ref(db, 'empleados_maestro/' + ("emp_" + Date.now() + "_" + Math.floor(Math.random() * 1000)));
                set(dbRef, nuevoEmpleado).catch(err => console.error("Error al guardar empleado CSV:", err));
                agregadosCount++;
            }

            if (agregadosCount > 0) {
                let mensaje = `Proceso completado. Se agregaron ${agregadosCount} empleados exitosamente.`;
                if (duplicadosCount > 0) mensaje += ` ${duplicadosCount} omitidos por cédula duplicada.`;
                showNotification(mensaje);
                logAuditoria('Importación CSV', `${agregadosCount} agregados, ${duplicadosCount} duplicados omitidos`);
            } else if (duplicadosCount > 0 && erroresCount === 0) {
                showNotification(`No se agregó ningún empleado nuevo: los ${duplicadosCount} registros ya existían (cédula duplicada).`, "error");
            } else if (erroresCount > 0) {
                showNotification("No se pudo agregar ningún empleado. Revisa el formato.", "error");
            }
            e.target.value = "";
        };
        reader.readAsText(file, "UTF-8");
    });

    document.getElementById('btn-toggle-master').addEventListener('click', function() {
        const section = document.getElementById('master-employee-section');
        const wasHidden = section.classList.contains('hidden');
        section.classList.toggle('hidden');
        this.classList.toggle('expanded', wasHidden);
        if (wasHidden) {
            section.classList.remove('animate-fade-in');
            void section.offsetWidth; // reinicia la animación
            section.classList.add('animate-fade-in');
        }
    });
    document.getElementById('btn-toggle-anexo').addEventListener('click', function() {
        const section = document.getElementById('anexo-avanzado-section');
        const wasHidden = section.classList.contains('hidden');
        section.classList.toggle('hidden');
        this.classList.toggle('expanded', wasHidden);
        if (wasHidden) {
            section.classList.remove('animate-fade-in');
            void section.offsetWidth;
            section.classList.add('animate-fade-in');
        }
    });
    document.getElementById('btn-close-master').addEventListener('click', () => {
        document.getElementById('master-employee-section').classList.add('hidden');
        document.getElementById('btn-toggle-master').classList.remove('expanded');
    });
    document.getElementById('btn-cancel-master').addEventListener('click', resetMasterForm);

    // LISTENER DE SELECCIONAR TODO EN TABLA DE TRANSACCIONES
    document.getElementById('th-select-all')?.addEventListener('change', toggleSelectAllTransactions);

    // CONTROL DEL CHECKBOX DE SELECCIÓN MASIVA DE EMPLEADOS (NASA UX CONTROL)
    document.getElementById('bulk-apply-employees')?.addEventListener('change', function(e) {
        const selectEmployee = document.getElementById('select-employee');
        if (e.target.checked) {
            selectEmployee.disabled = true;
            selectEmployee.removeAttribute('required');
            selectEmployee.value = "";
            showNotification("Modo de procesamiento MASIVO activado.");
        } else {
            selectEmployee.disabled = false;
            selectEmployee.setAttribute('required', 'true');
        }
    });

    // LISTENER PARA EL SELECT DE ACCIONES MASIVAS DE BORRADO EN TABLA
    document.getElementById('bulk-delete-select')?.addEventListener('change', handleBulkDeleteAction);

    // LISTENER PARA ELIMINAR TODOS LOS EMPLEADOS MAESTROS JUNTOS (CUADRO ROJO)
    document.getElementById('btn-bulk-delete-master')?.addEventListener('click', handleBulkDeleteMaster);

    document.getElementById('corte-quincena').addEventListener('change', (e) => {
        const checkboxTss = document.getElementById('aplicar-tss');
        checkboxTss.checked = (e.target.value === "30");
    });

    document.getElementById('btn-export-bhd-excel').addEventListener('click', exportarExcelBHDExtremis);
    document.getElementById('btn-export-excel-tss').addEventListener('click', exportarExcelTSS);
    document.getElementById('btn-export-excel-contadora').addEventListener('click', exportarExcelContadoraDetallado);
    document.getElementById('btn-calcular-prestaciones').addEventListener('click', calcularPrestacionesDominicanas);
    document.getElementById('btn-guardar-liquidacion-firebase').addEventListener('click', guardarLiquidacionFirebase);
    document.getElementById('btn-print-selected').addEventListener('click', ejecutarImpresionSeleccionadosMasivos);

    document.getElementById('master-employees-table').querySelector('tbody').addEventListener('click', handleMasterAction);
    document.getElementById('employee-table').querySelector('tbody').addEventListener('click', handleTransactionAction);
    document.getElementById('report-group-filter').addEventListener('change', renderReport);
    document.getElementById('btn-print-modal').addEventListener('click', ejecutarImpresionIndividualModal);
    document.getElementById('close-modal').addEventListener('click', closeModal);

    // LISTENERS DE LOS NUEVOS MÓDULOS: VACACIONES, LICENCIAS, HORAS EXTRAS, IMPUESTOS RD
    document.getElementById('vacaciones-form').addEventListener('submit', saveVacacion);
    document.getElementById('vac-empleado').addEventListener('change', actualizarSaldoVacaciones);
    document.getElementById('licencia-form').addEventListener('submit', saveLicencia);
    document.getElementById('horas-extra-form').addEventListener('submit', saveHorasExtra);
    document.getElementById('config-impuestos-form').addEventListener('submit', saveConfigImpuestos);

    syncFirebaseMaster();
    syncFirebaseTransactions();
    syncFirebaseVacaciones();
    syncFirebaseLicencias();
    syncFirebaseHorasExtra();
    syncFirebaseAuditoria();
    syncFirebaseConfigImpuestos();
    renderReport();
}

function showNotification(message, type = 'success') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;

    const msgEl = document.createElement('span');
    msgEl.className = 'toast-msg';
    msgEl.innerText = message;

    const progressEl = document.createElement('span');
    progressEl.className = 'toast-progress';

    toast.appendChild(msgEl);
    toast.appendChild(progressEl);
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 4000);
}

const round = (val) => Math.round(val * 100) / 100;

function getCicloIdentificador(quincena) {
    const hoy = new Date();
    return `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-D${quincena}`;
}

function getFechaLegible(quincena) {
    const hoy = new Date();
    const mes = hoy.toLocaleString('es-DO', { month: 'long' });
    return `${quincena} de ${mes}, ${hoy.getFullYear()}`;
}

function calculatePayroll(emp) {
    const diasTrabajados = Number(emp.days !== undefined ? emp.days : 12);

    // EVALUACIÓN DE ESTRATEGIA DE SUELDO: EDITABLE > SUELDO BASE QUINCENAL > SUELDO NOMINAL/2 > DEFECTO
    let sueldoBaseQuincenalElegido = SUELDO_BASE_QUINCENAL_DEFECTO;
    if (Number(emp.customSalary) > 0) {
        sueldoBaseQuincenalElegido = Number(emp.customSalary);
    } else if (Number(emp.sueldoBase) > 0) {
        sueldoBaseQuincenalElegido = Number(emp.sueldoBase);
    } else if (Number(emp.sueldoNominal) > 0) {
        sueldoBaseQuincenalElegido = round(Number(emp.sueldoNominal) / 2);
    }
    const brutoQuincenal = round((sueldoBaseQuincenalElegido / 12) * diasTrabajados);

    const adicionales = round(
        Number(emp.bVentas || 0) +
        Number(emp.bVentaExtra || 0) +
        Number(emp.bExtraEditable || 0) +
        Number(emp.bExtra || 0) +
        BONO_COMPENSACION_FIJO +
        Number(emp.bRegalia || 0) +
        Number(emp.bVacaciones || 0)
    );

    const brutoTotalQuincena = round(brutoQuincenal + adicionales);

    // DESGLOSE AFP / SFS SEGÚN CONFIGURACIÓN EDITABLE DE IMPUESTOS RD (ANEXO)
    let tssGlobal = 0;
    let afpMonto = 0;
    let sfsMonto = 0;
    if (emp.tieneTss === true) {
        if (emp.corteQuincena === "30") {
            tssGlobal = Number(configImpuestosRD.tssFijoQ2) || TSS_FIJA_PAGO_30;
            // Se prorratea el monto fijo entre AFP y SFS solo para fines de desglose visual
            const proporcionAfp = configImpuestosRD.afp / (configImpuestosRD.afp + configImpuestosRD.sfs);
            afpMonto = round(tssGlobal * proporcionAfp);
            sfsMonto = round(tssGlobal - afpMonto);
        } else {
            afpMonto = round(brutoQuincenal * (Number(configImpuestosRD.afp) / 100));
            sfsMonto = round(brutoQuincenal * (Number(configImpuestosRD.sfs) / 100));
            tssGlobal = round(afpMonto + sfsMonto);
        }
    }

    const totalDeducciones = round(tssGlobal + Number(emp.cxc || 0));
    const netoQuincenal = round(brutoTotalQuincena - totalDeducciones);

    return {
        brutoQuincenal,
        bonoCompensacionQuincena: BONO_COMPENSACION_FIJO,
        tssGlobal,
        afpMonto,
        sfsMonto,
        brutoTotalQuincena,
        totalDeducciones,
        netoQuincenal,
        sueldoBaseFijoOriginal: sueldoBaseQuincenalElegido
    };
}

// CÁLCULO DEL VALOR DE HORA ORDINARIA PARA HORAS EXTRAS (BASE: SUELDO MENSUAL / 23.83 / 8)
function calcularValorHoraOrdinaria(emp) {
    let sueldoMensual = SUELDO_BASE_QUINCENAL_DEFECTO * 2;
    if (Number(emp.sueldoNominal) > 0) {
        sueldoMensual = Number(emp.sueldoNominal);
    } else if (Number(emp.sueldoBase) > 0) {
        sueldoMensual = Number(emp.sueldoBase) * 2;
    } else if (Number(emp.customSalary) > 0) {
        sueldoMensual = Number(emp.customSalary) * 2;
    }
    return round(sueldoMensual / 23.83 / 8);
}

// CÁLCULO DE SALDO DE VACACIONES SEGÚN FECHA DE INGRESO (ART. 177 CÓDIGO DE TRABAJO RD)
function calcularDiasVacacionesDisponibles(fechaIngresoStr, diasYaTomados) {
    if (!fechaIngresoStr) {
        return { aniosServicio: 0, mesesServicio: 0, diasAcumulados: 0, diasDisponibles: -Number(diasYaTomados || 0) };
    }
    const fIngreso = new Date(fechaIngresoStr + 'T00:00:00');
    const hoy = new Date();
    const diffDias = Math.floor((hoy - fIngreso) / (1000 * 60 * 60 * 24));
    const aniosServicio = Math.floor(diffDias / 365);
    const mesesServicio = Math.floor(diffDias / 30);

    let diasAcumulados = 0;
    if (aniosServicio >= 1) {
        diasAcumulados = aniosServicio * 14;
    } else {
        diasAcumulados = round(mesesServicio * 1.16);
    }

    const diasDisponibles = round(diasAcumulados - Number(diasYaTomados || 0));
    return { aniosServicio, mesesServicio, diasAcumulados, diasDisponibles };
}

function toggleSelectAllTransactions(e) {
    const checked = e.target.checked;
    const checkboxes = document.querySelectorAll('.cb-select-pago');
    checkboxes.forEach(cb => cb.checked = checked);
}

function generarNodoVolanteHtml(emp) {
    const cal = calculatePayroll(emp);
    const tagQuincena = (emp.corteQuincena === "15") ? "1ra Q" : "2da Q";
    const fechaLimpia = emp.fechaProcesado;

    const logoHtml = `
        <img src="logo.png" alt="Logo GD" style="width: 55px; height: 55px; object-fit: contain; margin-right: 12px; flex-shrink: 0;" />
    `;

    const div = document.createElement('div');
    div.className = 'payroll-stub';

    div.style.cssText = `
        display: flex !important;
        flex-direction: column !important;
        justify-content: space-between !important;
        box-sizing: border-box !important;
        width: 100% !important;
        height: 122mm !important;
        border: 2px dashed #000000 !important;
        padding: 12px 15px !important;
        background: #ffffff !important;
        font-family: 'Courier New', Courier, monospace !important;
        font-size: 0.8rem !important;
        color: #000000 !important;
    `;

    div.innerHTML = `
        <div class="stub-header" style="border-bottom: 2px solid #000; padding-bottom: 6px; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center; width: 100%;">
            <div style="display: flex; align-items: center;">
                ${logoHtml}
                <div style="display: flex; flex-direction: column; justify-content: center;">
                    <span style="font-weight: 900; font-size: 1.2rem; letter-spacing: 0.5px; color: #000000; line-height: 1.1;">DISCOMSA</span>
                    <span style="font-size: 0.65rem; font-weight: 700; color: #000000; text-transform: uppercase; letter-spacing: 0.2px;">Distribuidora y Comercializadora Santos Aybar</span>
                </div>
            </div>
            <div style="text-align: right; display: flex; flex-direction: column; justify-content: center; align-items: flex-end;">
                <span style="font-weight: 800; font-size: 1rem; color: #000000; letter-spacing: 0.5px;">VOLANTE OFICIAL</span>
                <span style="font-size: 0.75rem; font-weight: 700; color: #000000; border: 1.5px solid #000000; padding: 1px 6px; border-radius: 2px; margin-top: 3px; display: inline-block; text-align: center;">${tagQuincena}</span>
            </div>
        </div>

        <div style="text-align:center; text-decoration:underline; margin-bottom:8px; font-weight:bold; font-size: 1.05rem; letter-spacing: 0.5px;">COMPROBANTE DE PAGO DE NÓMINA</div>

        <div style="border: 1px solid #000; padding: 6px 10px; margin-bottom: 8px; font-size: 0.75rem; line-height: 1.3;">
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 4px;">
                <div><strong>Empleado:</strong> <span>${emp.name}</span></div>
                <div><strong>Fecha Emisión:</strong> <span>${fechaLimpia}</span></div>
                <div><strong>Cédula:</strong> <span>${emp.cedula}</span></div>
                <div><strong>Grupo Nómina:</strong> <span>${emp.payrollGroup}</span></div>
                <div><strong>NSS:</strong> <span>${emp.nss || '-'}</span></div>
                <div><strong>Esquema Sueldo:</strong> <span>Sueldo Nominal RD$ 18421 RD$ ${cal.sueldoBaseFijoOriginal.toFixed(2)}</span></div>
            </div>
        </div>

        <div style="display: flex; gap: 10px; margin-bottom: 8px; flex: 1; align-items: stretch;">
            <div style="flex: 1; border: 1px solid #000; padding: 6px 8px; display: flex; flex-direction: column; justify-content: space-between; font-size: 0.7rem;">
                <div>
                    <div style="text-decoration:underline; font-weight: bold; margin-bottom: 4px; text-align: center;">INGRESOS PERCIBIDOS</div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>Sueldo base:(${emp.days}*${(cal.sueldoBaseFijoOriginal/12).toFixed(2)})</span> <span>RD$ ${cal.brutoQuincenal.toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>Comisión Ventas:</span> <span>RD$ ${Number(emp.bVentas || 0).toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>Bono por venta:</span> <span>RD$ ${Number(emp.bVentaExtra || 0).toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>Bono extra:</span> <span>RD$ ${Number(emp.bExtraEditable || 0).toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>Compensación:</span> <span>RD$ ${(Number(emp.bExtra || 0) + cal.bonoCompensacionQuincena).toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>Regalía Pascual:</span> <span>RD$ ${Number(emp.bRegalia || 0).toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>Vacaciones:</span> <span>RD$ ${Number(emp.bVacaciones || 0).toFixed(2)}</span></div>
                </div>
                <div style="border-top: 1px dashed #000; padding-top: 3px; display: flex; justify-content: space-between; font-weight: bold; font-size: 0.75rem;">
                    <span>Total Ingresos:</span> <span>RD$ ${cal.brutoTotalQuincena.toLocaleString(undefined, {minimumFractionDigits:2})}</span>
                </div>
            </div>

            <div style="flex: 1; border: 1px solid #000; padding: 6px 8px; display: flex; flex-direction: column; justify-content: space-between; font-size: 0.7rem;">
                <div>
                    <div style="text-decoration:underline; font-weight: bold; margin-bottom: 4px; text-align: center;">RETENCIONES Y DESCUENTOS</div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>AFP (${configImpuestosRD.afp}%):</span> <span>RD$ ${cal.afpMonto.toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>SFS (${configImpuestosRD.sfs}%):</span> <span>RD$ ${cal.sfsMonto.toFixed(2)}</span></div>
                    <div style="display: flex; justify-content: space-between; margin-bottom: 2px;"><span>CxC / Préstamos:</span> <span>RD$ ${Number(emp.cxc || 0).toFixed(2)}</span></div>
                </div>
                <div style="border-top: 1px dashed #000; padding-top: 3px; display: flex; justify-content: space-between; font-weight: bold; font-size: 0.75rem;">
                    <span>Total Deducciones:</span> <span>RD$ ${cal.totalDeducciones.toLocaleString(undefined, {minimumFractionDigits:2})}</span>
                </div>
            </div>
        </div>

        <div style="border: 2px solid #000; padding: 6px 10px; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center; background: #f3f4f6 !important;">
            <strong style="font-size: 0.85rem; letter-spacing: 0.5px;">MONTO A PAGAR:</strong>
            <strong style="font-size: 1.1rem; font-weight: 900;">RD$ ${cal.netoQuincenal.toLocaleString(undefined, {minimumFractionDigits:2})}</strong>
        </div>

        <div style="border: 1px solid #000; padding: 5px 8px; font-size: 0.7rem; line-height: 1.3;">
            <div style="display: grid; grid-template-columns: 1fr 1.2fr 0.8fr; gap: 10px; border-bottom: 1px solid #000; padding-bottom: 2px; margin-bottom: 2px; font-weight: bold;">
                <div>Método de Pago</div>
                <div>Nota / Comentario</div>
                <div style="text-align: right;">Estado</div>
            </div>
            <div style="display: grid; grid-template-columns: 1fr 1.2fr 0.8fr; gap: 10px;">
                <div style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">Transferencia BHD León</div>
                <div style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${emp.notaPago || '--'}</div>
                <div style="text-align: right; font-weight: bold; color: green;">Procesado</div>
            </div>
        </div>

        <div style="text-align: center; font-size: 9px; margin-top: 6px; border-top: 1px solid #000; padding-top: 4px;">
            Documento emitido de forma oficial por el departamento de nómina de DISCOMSA.
        </div>
    `;
    return div;
}

function ejecutarImpresionSeleccionadosMasivos() {
    const checkedBoxes = document.querySelectorAll('.cb-select-pago:checked');
    if (checkedBoxes.length === 0) {
        showNotification("Por favor, seleccione al menos una casilla de verificación en la lista de transacciones.", "error");
        return;
    }

    triggerProgressAnimation();
    const wrapper = document.getElementById('print-area-wrapper');
    wrapper.innerHTML = '';

    for (let i = 0; i < checkedBoxes.length; i += 2) {
        const pageBlock = document.createElement('div');
        pageBlock.className = 'print-page-block';

        const id1 = checkedBoxes[i].dataset.id;
        const trans1 = payrollTransactions.find(t => t.id === id1);
        pageBlock.appendChild(generarNodoVolanteHtml(trans1));

        if (checkedBoxes[i + 1]) {
            const id2 = checkedBoxes[i + 1].dataset.id;
            const trans2 = payrollTransactions.find(t => t.id === id2);
            pageBlock.appendChild(generarNodoVolanteHtml(trans2));
        }

        wrapper.appendChild(pageBlock);
    }

    setTimeout(() => { window.print(); }, 250);
}

function ejecutarImpresionIndividualModal() {
    if (!transaccionModalActiva) return;
    triggerProgressAnimation();
    const wrapper = document.getElementById('print-area-wrapper');
    wrapper.innerHTML = '';

    const pageBlock = document.createElement('div');
    pageBlock.className = 'print-page-block';

    pageBlock.appendChild(generarNodoVolanteHtml(transaccionModalActiva));
    pageBlock.appendChild(generarNodoVolanteHtml(transaccionModalActiva));

    wrapper.appendChild(pageBlock);
    setTimeout(() => { window.print(); }, 250);
}

// CORRECCIÓN GRAMATICAL Y DE CODIFICACIÓN EN EXPORTABLES (BOM UTF-8 PARA MS EXCEL EN ESPAÑOL)
function exportarExcelBHDExtremis() {
    if (payrollTransactions.length === 0) {
        showNotification("No hay transacciones activas en este corte para dispersar.", "error");
        return;
    }

    triggerProgressAnimation();
    let csvContent = "NUMERO DE CUENTA;NOMBRE COMPLETO;DOCUMENTO DE IDENTIDAD;MONTO A PAGAR;COMENTARIO\n";

    payrollTransactions.forEach(t => {
        const cal = calculatePayroll(t);
        const numeroCuenta = t.bankAccount.replace(/[^0-9]/g, '');
        const nombreCompleto = t.name.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/;/g, '');
        const documentoIdentidad = t.cedula.replace(/[^0-9]/g, '');
        const montoAPagar = cal.netoQuincenal.toFixed(2);
        const comentario = "PAGO NOMINA BHD LEON";

        csvContent += `"${numeroCuenta}";"${nombreCompleto}";"${documentoIdentidad}";"${montoAPagar}";"${comentario}"\n`;
    });

    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute("href", url);
    link.setAttribute("download", `DISPERSION_BHD_LEON${new Date().toISOString().slice(0,10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showNotification("Matriz de dispersión limpia generada por columnas para BHD León.");
}

function exportarExcelTSS() {
    if (payrollTransactions.length === 0) {
        showNotification("No hay registros quincenales para compilar la TSS.", "error");
        return;
    }

    triggerProgressAnimation();
    let csvContent = "Cedula;Nombre Empleado;NSS;Dias Trabajados;Salario Base Quincenal;Aporte TSS;Monto a Pagar;Metodo de Pago\n";

    payrollTransactions.forEach(t => {
        const cal = calculatePayroll(t);
        const cedulaLimpia = t.cedula.replace(/[^0-9]/g, '');
        const nssLimpio = (t.nss || '0000000000').replace(/[^0-9]/g, '');
        const diasQuincenales = t.days !== undefined ? t.days : 12;
        const salarioBaseQuincenal = t.tieneTss === true ? cal.brutoQuincenal : 0.00;
        const aporteTSS = cal.tssGlobal.toFixed(2);
        const montoAPagar = cal.netoQuincenal.toFixed(2);
        const metodoPago = "Transferencia BHD Leon";

        csvContent += `"${cedulaLimpia}";"${t.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "")}";"${nssLimpio}";"${diasQuincenales}";"${salarioBaseQuincenal.toFixed(2)}";"${aporteTSS}";"${montoAPagar}";"${metodoPago}"\n`;
    });

    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute("href", url);
    link.setAttribute("download", `PAGO_NOMINA_DISCOMSA_${new Date().getFullYear()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showNotification("Estructura de TSS Quincenal con Montos y Métodos exportada.");
}

function exportarExcelContadoraDetallado() {
    if (payrollTransactions.length === 0) {
        showNotification("No hay transacciones procesadas para generar el reporte de contabilidad.", "error");
        return;
    }

    triggerProgressAnimation();
    let csvContent = "Cedula;Nombre Empleado;Grupo de Nomina;Dias Trab.;Sueldo Base Quinc.;Comision Ventas;Bono por Venta;Bono Extra;Bono Comp. Fijo;Regalia Pascual;Vacaciones;Total Ingresos Brutos;Deduccion TSS;Prestamos/CxC;Total Deducciones;MONTO NETO A PAGAR;Comentario\n";

    payrollTransactions.forEach(t => {
        const cal = calculatePayroll(t);
        const cedulaFormato = t.cedula;
        const nombreEmpleado = t.name.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/;/g, '');
        const dias = t.days !== undefined ? t.days : 12;
        const sueldoBase = cal.brutoQuincenal.toFixed(2);
        const comision = Number(t.bVentas || 0).toFixed(2);
        const bonoVentaExtra = Number(t.bVentaExtra || 0).toFixed(2);
        const bonoExtraEditable = Number(t.bExtraEditable || 0).toFixed(2);
        const bonoCompFijo = cal.bonoCompensacionQuincena.toFixed(2);
        const regalia = Number(t.bRegalia || 0).toFixed(2);
        const vacaciones = Number(t.bVacaciones || 0).toFixed(2);
        const totalIngresos = cal.brutoTotalQuincena.toFixed(2);
        const tss = cal.tssGlobal.toFixed(2);
        const cxc = Number(t.cxc || 0).toFixed(2);
        const totalDeducciones = cal.totalDeducciones.toFixed(2);
        const netoFinal = cal.netoQuincenal.toFixed(2);
        const comentario = (t.notaPago || '--').normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/;/g, '');

        csvContent += `"${cedulaFormato}";"${nombreEmpleado}";"${t.payrollGroup}";"${dias}";"${sueldoBase}";"${comision}";"${bonoVentaExtra}";"${bonoExtraEditable}";"${bonoCompFijo}";"${regalia}";"${vacaciones}";"${totalIngresos}";"${tss}";"${cxc}";"${totalDeducciones}";"${netoFinal}";"${comentario}"\n`;
    });

    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute("href", url);
    link.setAttribute("download", `REPORTE_CONTABILIDAD_DISCOMSA_${new Date().toISOString().slice(0,10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showNotification("Reporte detallado para la contadora generado de manera exitosa.");
}

function calcularPrestacionesDominicanas() {
    const fIngreso = new Date(document.getElementById('liq-fecha-ingreso').value);
    const fSalida = new Date(document.getElementById('liq-fecha-salida').value);
    const sueldoMensual = parseFloat(document.getElementById('liq-sueldo').value) || 0;
    const tipo = document.getElementById('liq-tipo').value;

    if (fSalida <= fIngreso) {
        showNotification("La fecha de salida debe ser posterior a la de ingreso.", "error");
        return;
    }

    triggerProgressAnimation();
    const diffTiempo = Math.abs(fSalida - fIngreso);
    const totalDiasClasificados = Math.ceil(diffTiempo / (1000 * 60 * 60 * 24));

    const anos = Math.floor(totalDiasClasificados / 365);
    const meses = Math.floor((totalDiasClasificados % 365) / 30);
    const salarioDiarioPromedio = round(sueldoMensual / 23.83);

    let diasPreaviso = 0;
    let diasCesantia = 0;
    let diasVacaciones = 0;

    if (tipo === "despido") {
        if (meses >= 3 && meses < 6) diasPreaviso = 7;
        else if (meses >= 6 && meses < 12) diasPreaviso = 14;
        else if (anos >= 1) diasPreaviso = 28;

        if (meses >= 3 && meses < 6) diasCesantia = 6;
        else if (meses >= 6 && meses < 12) diasCesantia = 13;

        if (anos >= 1 && anos < 5) diasCesantia = anos * 21;
        else if (anos >= 5) diasCesantia = anos * 23;
    }

    diasVacaciones = meses * 1.16;
    if (anos >= 1) diasVacaciones = 14;

    const montoPreaviso = round(diasPreaviso * salarioDiarioPromedio);
    const montoCesantia = round(diasCesantia * salarioDiarioPromedio);
    const montoVacaciones = round(diasVacaciones * salarioDiarioPromedio);

    const mesGradualSeno = fSalida.getMonth() + 1;
    const montoNavidad = round((sueldoMensual * mesGradualSeno) / 12);
    const totalLiquidacion = round(montoPreaviso + montoCesantia + montoVacaciones + montoNavidad);

    document.getElementById('cell-dias-preaviso').innerText = diasPreaviso;
    document.getElementById('cell-monto-preaviso').innerText = `RD$ ${montoPreaviso.toLocaleString()}`;
    document.getElementById('cell-dias-cesantia').innerText = diasCesantia;
    document.getElementById('cell-monto-cesantia').innerText = `RD$ ${montoCesantia.toLocaleString()}`;
    document.getElementById('cell-dias-vacaciones').innerText = diasVacaciones.toFixed(1);
    document.getElementById('cell-monto-vacaciones').innerText = `RD$ ${montoVacaciones.toLocaleString()}`;
    document.getElementById('cell-monto-navidad').innerText = `RD$ ${montoNavidad.toLocaleString()}`;
    document.getElementById('cell-total-liquidacion').innerText = `RD$ ${totalLiquidacion.toLocaleString()}`;

    document.getElementById('wrapper-resultados-liquidacion').classList.remove('hidden');

    cacheUltimoCalculoLiquidacion = {
        fechaCalculo: new Date().toLocaleString(),
        rangoLaboral: `${anos} años y ${meses} meses`,
        montoTotal: totalLiquidacion,
        tipoDesvinculacion: tipo
    };
}

function guardarLiquidacionFirebase() {
    if (!cacheUltimoCalculoLiquidacion) return;
    triggerProgressAnimation();
    dbPushSafe('auditoria_prestaciones_historico', cacheUltimoCalculoLiquidacion)
        .then((res) => {
            if (res && res.offline) {
                showNotification("Sin conexión: cálculo guardado localmente, se sincronizará al reconectar.");
            } else {
                showNotification("Cálculo de prestaciones respaldado en Ledger Central Firebase.");
            }
            logAuditoria('Cálculo de Prestaciones', `Monto: RD$ ${cacheUltimoCalculoLiquidacion.montoTotal.toLocaleString()} - ${cacheUltimoCalculoLiquidacion.tipoDesvinculacion}`);
        });
}

function syncFirebaseMaster() {
    // Si no hay conexión al arrancar, pinta de inmediato con el último caché conocido
    if (!navigator.onLine) {
        const cache = leerCacheLocal('empleados_maestro');
        if (cache !== null) aplicarDatosEmpleadosMaestro(cache);
    }
    onValue(ref(db, 'empleados_maestro'), (snapshot) => {
        const data = snapshot.val();
        guardarCacheLocal('empleados_maestro', data);
        aplicarDatosEmpleadosMaestro(data);
        marcarBootListo('master');
    });
}

function aplicarDatosEmpleadosMaestro(data) {
    masterEmployees = [];
    const select = document.getElementById('select-employee');
    const selectVac = document.getElementById('vac-empleado');
    const selectLic = document.getElementById('lic-empleado');
    const selectHe = document.getElementById('he-empleado');
    select.innerHTML = '<option value="">-- Seleccione un empleado --</option>';
    selectVac.innerHTML = '<option value="">-- Seleccione un empleado --</option>';
    selectLic.innerHTML = '<option value="">-- Seleccione --</option>';
    selectHe.innerHTML = '<option value="">-- Seleccione --</option>';

    if (data) {
        Object.keys(data).forEach(key => {
            const emp = { id: key, ...data[key] };
            masterEmployees.push(emp);

            const opt = document.createElement('option');
            opt.value = emp.id;
            opt.innerText = `${emp.name} (${emp.cedula})`;
            select.appendChild(opt);
            selectVac.appendChild(opt.cloneNode(true));
            selectLic.appendChild(opt.cloneNode(true));
            selectHe.appendChild(opt.cloneNode(true));
        });
    }
    // Guía ambiental: si aún no hay empleados, invita suavemente a configurar el maestro
    document.getElementById('btn-toggle-master')?.classList.toggle('btn-guide-beacon', masterEmployees.length === 0);
    renderMasterTable();
}

function syncFirebaseTransactions() {
    if (!navigator.onLine) {
        const cache = leerCacheLocal('nomina_discomsa');
        if (cache !== null) aplicarDatosTransacciones(cache);
    }
    onValue(ref(db, 'nomina_discomsa'), (snapshot) => {
        const data = snapshot.val();
        guardarCacheLocal('nomina_discomsa', data);
        aplicarDatosTransacciones(data);
        marcarBootListo('transactions');
    });
}

function aplicarDatosTransacciones(data) {
    payrollTransactions = [];
    if (data) {
        Object.keys(data).forEach(key => {
            payrollTransactions.push({ id: key, ...data[key] });
        });
    }
    renderActiveTable();
    renderHistoryTable();
    renderReport();
    populateGroupFilter();
}

// PROCESAMIENTO QUINCENAL UNIFICADO (INDIVIDUAL O MASIVO SIMULTÁNEO)
function processQuincenalPayment(e) {
    e.preventDefault();
    const isMasivo = document.getElementById('bulk-apply-employees').checked;
    const empMasterId = document.getElementById('select-employee').value;
    const quincena = document.getElementById('corte-quincena').value;
    const cicloActual = getCicloIdentificador(quincena);
    const tieneTss = document.getElementById('aplicar-tss').checked;

    const inputDays = parseInt(document.getElementById('emp-days').value);
    if (isNaN(inputDays) || inputDays < 0 || inputDays > 12) {
        showNotification("ERROR CRÍTICO: Los días trabajados deben ser un número entre 0 y 12.", "error");
        return;
    }

    const btnSubmitPayroll = document.querySelector('.submit-payroll-btn');
    triggerProgressAnimation();
    setButtonLoading(btnSubmitPayroll, true, 'Procesando...');

    const payloadBase = {
        quincena,
        cicloActual,
        tieneTss,
        days: inputDays,
        bVentas: parseFloat(document.getElementById('bono-ventas').value) || 0,
        bVentaExtra: parseFloat(document.getElementById('bono-por-venta').value) || 0,
        bExtraEditable: parseFloat(document.getElementById('bono-extra-editable').value) || 0,
        bExtra: parseFloat(document.getElementById('bono-extra').value) || 0,
        bRegalia: parseFloat(document.getElementById('ganancia-regalia').value) || 0,
        bVacaciones: parseFloat(document.getElementById('ganancia-vacaciones').value) || 0,
        cxc: parseFloat(document.getElementById('cxc').value) || 0,
        notaPago: document.getElementById('nota-pago').value.trim() || '--'
    };

    if (isMasivo) {
        if (masterEmployees.length === 0) {
            showNotification("No hay empleados en el maestro para procesar.", "error");
            setButtonLoading(btnSubmitPayroll, false);
            return;
        }

        let procesados = 0;
        let omitidos = 0;

        masterEmployees.forEach(elegido => {
            const yaExistePago = payrollTransactions.some(t => t.cedula === elegido.cedula && t.cicloId === cicloActual);
            if (yaExistePago) {
                omitidos++;
                return;
            }

            const transactionData = {
                name: elegido.name,
                cedula: elegido.cedula,
                nss: elegido.nss,
                bankAccount: elegido.bankAccount,
                incomeType: elegido.incomeType,
                payrollGroup: elegido.payrollGroup,
                customSalary: elegido.customSalary || "",
                corteQuincena: payloadBase.quincena,
                cicloId: payloadBase.cicloActual,
                tieneTss: payloadBase.tieneTss,
                days: payloadBase.days,
                bVentas: payloadBase.bVentas,
                bVentaExtra: payloadBase.bVentaExtra,
                bExtraEditable: payloadBase.bExtraEditable,
                bExtra: payloadBase.bExtra,
                bRegalia: payloadBase.bRegalia,
                bVacaciones: payloadBase.bVacaciones,
                cxc: payloadBase.cxc,
                notaPago: payloadBase.notaPago,
                fechaProcesado: getFechaLegible(payloadBase.quincena),
                timestampReal: new Date().toLocaleString()
            };

            dbPushSafe('nomina_discomsa', transactionData);
            procesados++;
        });

        showNotification(`Lote masivo: ${procesados} procesados. ${omitidos} omitidos por pago duplicado.`);
        logAuditoria('Pago Masivo', `${procesados} empleados procesados - Ciclo ${cicloActual}`);
        document.getElementById('payroll-execution-form').reset();
        document.getElementById('emp-days').value = "12";
        document.getElementById('select-employee').disabled = false;
        document.getElementById('select-employee').setAttribute('required', 'true');
        document.getElementById('bulk-apply-employees').checked = false;
        document.getElementById('aplicar-tss').checked = true;
        setButtonLoading(btnSubmitPayroll, false);

    } else {
        if (!empMasterId) {
            showNotification("ERROR: Debe seleccionar un empleado válido.", "error");
            setButtonLoading(btnSubmitPayroll, false);
            return;
        }

        const elegido = masterEmployees.find(x => x.id === empMasterId);
        const yaExistePago = payrollTransactions.some(t => t.cedula === elegido.cedula && t.cicloId === cicloActual);
        if (yaExistePago) {
            showNotification(`ERROR CRÍTICO: ${elegido.name} ya tiene un pago registrado para este ciclo.`, "error");
            setButtonLoading(btnSubmitPayroll, false);
            return;
        }

        const transactionData = {
            name: elegido.name,
            cedula: elegido.cedula,
            nss: elegido.nss,
            bankAccount: elegido.bankAccount,
            incomeType: elegido.incomeType,
            payrollGroup: elegido.payrollGroup,
            customSalary: elegido.customSalary || "",
            corteQuincena: payloadBase.quincena,
            cicloId: payloadBase.cicloActual,
            tieneTss: payloadBase.tieneTss,
            days: payloadBase.days,
            bVentas: payloadBase.bVentas,
            bVentaExtra: payloadBase.bVentaExtra,
            bExtraEditable: payloadBase.bExtraEditable,
            bExtra: payloadBase.bExtra,
            bRegalia: payloadBase.bRegalia,
            bVacaciones: payloadBase.bVacaciones,
            cxc: payloadBase.cxc,
            notaPago: payloadBase.notaPago,
            fechaProcesado: getFechaLegible(payloadBase.quincena),
            timestampReal: new Date().toLocaleString()
        };

        dbPushSafe('nomina_discomsa', transactionData)
            .then((res) => {
                if (res && res.offline) {
                    showNotification(`Sin conexión: pago de ${elegido.name} guardado localmente, se sincronizará al reconectar.`);
                } else {
                    showNotification(`Pago quincenal para ${elegido.name} ejecutado.`);
                }
                logAuditoria('Pago Procesado', `${elegido.name} (${elegido.cedula}) - Ciclo ${cicloActual}`);
                document.getElementById('payroll-execution-form').reset();
                document.getElementById('emp-days').value = "12";
                document.getElementById('aplicar-tss').checked = true;
            })
            .finally(() => setButtonLoading(btnSubmitPayroll, false));
    }
}

function saveMasterEmployee(e) {
    e.preventDefault();
    const id = document.getElementById('master-emp-id').value;
    const btn = document.getElementById('btn-save-master');

    const cedulaIngresada = document.getElementById('master-cedula').value.trim();
    const duplicado = masterEmployees.find(x => x.cedula.trim().toLowerCase() === cedulaIngresada.toLowerCase() && x.id !== id);
    if (duplicado) {
        showNotification(`ERROR: Ya existe un empleado con la cédula ${cedulaIngresada} (${duplicado.name}).`, "error");
        return;
    }

    triggerProgressAnimation();
    setButtonLoading(btn, true, id ? 'Actualizando...' : 'Guardando...');

    const masterData = {
        name: document.getElementById('master-name').value.trim(),
        cedula: cedulaIngresada,
        nss: document.getElementById('master-nss').value.trim(),
        bankAccount: document.getElementById('master-bank').value.trim(),
        incomeType: document.getElementById('master-income-type').value,
        customSalary: document.getElementById('master-income-type').value === "Editable" ? (parseFloat(document.getElementById('master-custom-salary').value) || "") : "",
        payrollGroup: document.getElementById('master-group').value,
        fechaIngreso: document.getElementById('master-fecha-ingreso').value || "",
        sueldoNominal: parseFloat(document.getElementById('master-sueldo-nominal').value) || "",
        sueldoBase: parseFloat(document.getElementById('master-sueldo-base').value) || ""
    };

    if (id) {
        dbSetSafe(`empleados_maestro/${id}`, masterData)
            .then((res) => {
                showNotification(res && res.offline ? "Sin conexión: cambios guardados localmente, se sincronizarán al reconectar." : "Empleado maestro actualizado.");
                logAuditoria('Actualizar Empleado', `${masterData.name} (${masterData.cedula})`);
                resetMasterForm();
            })
            .finally(() => setButtonLoading(btn, false));
    } else {
        dbPushSafe('empleados_maestro', masterData)
            .then((res) => {
                showNotification(res && res.offline ? "Sin conexión: empleado guardado localmente, se sincronizará al reconectar." : "Nuevo empleado guardado en Firebase.");
                logAuditoria('Nuevo Empleado', `${masterData.name} (${masterData.cedula})`);
                resetMasterForm();
            })
            .finally(() => setButtonLoading(btn, false));
    }
}

function renderMasterTable() {
    const tbody = document.querySelector('#master-employees-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '';
    masterEmployees.forEach(emp => {
        let tagSueldo = 'Fijo (Defecto Empresa)';
        if (emp.incomeType === "Editable" && emp.customSalary) {
            tagSueldo = `Editable (RD$ ${Number(emp.customSalary).toFixed(2)})`;
        } else if (emp.sueldoBase) {
            tagSueldo = `Base Quinc: RD$ ${Number(emp.sueldoBase).toFixed(2)}`;
        } else if (emp.sueldoNominal) {
            tagSueldo = `Nominal: RD$ ${Number(emp.sueldoNominal).toFixed(2)}`;
        }
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td data-label="Cédula">${emp.cedula}</td>
            <td data-label="Nombre"><strong>${emp.name}</strong> <small style="display:block; color:#a855f7;">${tagSueldo}</small></td>
            <td data-label="Grupo">${emp.payrollGroup}</td>
            <td data-label="Cuenta">${emp.bankAccount}</td>
            <td data-label="Acciones" class="cell-nolabel">
                <button class="btn btn-secondary btn-small" data-action="edit-master" data-id="${emp.id}">✏️</button>
                <button class="btn btn-danger btn-small" data-action="delete-master" data-id="${emp.id}">🗑️</button>
            </td>
        `;
        tbody.appendChild(tr);
    });
}

function renderActiveTable() {
    const tbody = document.querySelector('#employee-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const mainCheckbox = document.getElementById('th-select-all');
    if (mainCheckbox) mainCheckbox.checked = false;

    payrollTransactions.forEach(emp => {
        const cal = calculatePayroll(emp);
        const tagCicloCorto = (emp.corteQuincena === "15") ? "1ra Q" : "2da Q";
        const tr = document.createElement('tr');

        tr.innerHTML = `
            <td class="cell-nolabel" style="text-align: center;">
                <input type="checkbox" class="cb-select-pago" data-id="${emp.id}" style="cursor:pointer;">
            </td>
            <td data-label="Cédula"><strong>${emp.cedula}</strong></td>
            <td data-label="Empleado">${emp.name}</td>
            <td data-label="Grupo">${emp.payrollGroup}</td>
            <td data-label="Corte">${tagCicloCorto}</td>
            <td data-label="Días">${emp.days}</td>
            <td data-label="Monto a Pagar"><strong>RD$ ${cal.netoQuincenal.toLocaleString(undefined, {minimumFractionDigits: 2})}</strong></td>
            <td data-label="Acciones" class="cell-nolabel">
                <button class="btn btn-primary btn-small" data-action="show-trans" data-id="${emp.id}">📄 Recibo</button>
                <button class="btn btn-danger btn-small" data-action="delete-trans" data-id="${emp.id}">🗑️</button>
            </td>
        `;

        const checkbox = tr.querySelector('.cb-select-pago');
        checkbox.addEventListener('change', () => {
            const totalCheckboxes = document.querySelectorAll('.cb-select-pago').length;
            const checkedCheckboxes = document.querySelectorAll('.cb-select-pago:checked').length;
            if (mainCheckbox) {
                mainCheckbox.checked = (totalCheckboxes === checkedCheckboxes);
            }
        });

        tbody.appendChild(tr);
    });
}

function renderHistoryTable() {
    const tbody = document.querySelector('#history-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '';
    const sorted = [...payrollTransactions].reverse();
    sorted.forEach(emp => {
        const cal = calculatePayroll(emp);
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td data-label="Timestamp" style="font-size:0.75rem; color:#a0a0aa;">${emp.timestampReal || 'N/A'}</td>
            <td data-label="Cédula">${emp.cedula}</td>
            <td data-label="Nombre"><strong>${emp.name}</strong></td>
            <td data-label="Ciclo"><span style="color:#b2a4d4;">${emp.cicloId}</span></td>
            <td data-label="Bruto">RD$ ${cal.brutoTotalQuincena.toFixed(2)}</td>
            <td data-label="Deducciones">RD$ ${cal.totalDeducciones.toFixed(2)}</td>
            <td data-label="Monto a Pagar"><strong style="color:#22c55e;">RD$ ${cal.netoQuincenal.toFixed(2)}</strong></td>
        `;
        tbody.appendChild(tr);
    });
}

function renderReport() {
    const report = document.getElementById('report-summary');
    if (!report) return;
    const filter = document.getElementById('report-group-filter').value;
    const filtered = filter === 'Todos' ? payrollTransactions : payrollTransactions.filter(e => e.payrollGroup === filter);

    if (filtered.length === 0) {
        report.innerHTML = `<div class="card" style="color: var(--text-secondary)">Sin registros de transacciones.</div>`;
        return;
    }

    const summary = filtered.reduce((acc, emp) => {
        const c = calculatePayroll(emp);
        acc.totalTSS += c.tssGlobal;
        acc.totalNeto += c.netoQuincenal;
        acc.count++;
        return acc;
    }, { totalTSS: 0, totalNeto: 0, count: 0 });

    report.innerHTML = `
        <div class="card" style="border-left: 5px solid var(--success-green); background: var(--bg-main);">
            <strong style="color: var(--text-primary); display:block; margin-bottom:10px;">Consolidado Realtime (${summary.count} pagos)</strong>
            <p>TSS Total (5.91% / Fijo 30): RD$ ${summary.totalTSS.toLocaleString(undefined,{minimumFractionDigits:2})}</p>
            <hr style="margin:12px 0; border: none; border-top:1px solid var(--border-color);">
            <p style="font-size:1.1rem;"><strong>MONTO A PAGAR TOTAL: <span id="report-total-neto" style="color: var(--success-green)">RD$ 0.00</span></strong></p>
        </div>
    `;
    animateNumberCurrency(document.getElementById('report-total-neto'), summary.totalNeto);
}

function handleMasterAction(e) {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;

    if (action === 'edit-master') {
        const emp = masterEmployees.find(x => x.id === id);
        if (!emp) return;
        document.getElementById('master-emp-id').value = emp.id;
        document.getElementById('master-name').value = emp.name;
        document.getElementById('master-cedula').value = emp.cedula;
        document.getElementById('master-nss').value = emp.nss;
        document.getElementById('master-bank').value = emp.bankAccount;
        document.getElementById('master-income-type').value = emp.incomeType;

        const wrapper = document.getElementById('wrapper-custom-salary');
        const input = document.getElementById('master-custom-salary');
        if (emp.incomeType === "Editable") {
            wrapper.classList.remove('hidden');
            input.setAttribute('required', 'true');
            input.value = emp.customSalary || "";
        } else {
            wrapper.classList.add('hidden');
            input.removeAttribute('required');
            input.value = "";
        }

        document.getElementById('master-group').value = emp.payrollGroup;
        document.getElementById('master-fecha-ingreso').value = emp.fechaIngreso || '';
        document.getElementById('master-sueldo-nominal').value = emp.sueldoNominal || '';
        document.getElementById('master-sueldo-base').value = emp.sueldoBase || '';
        document.getElementById('btn-save-master').innerText = 'Actualizar Datos Fijos';
        document.getElementById('btn-cancel-master').classList.remove('hidden');
    } else if (action === 'delete-master') {
        const emp = masterEmployees.find(x => x.id === id);
        if (confirm("¿Eliminar empleado de la base de datos fija de Firebase?")) {
            triggerProgressAnimation();
            dbRemoveSafe(`empleados_maestro/${id}`)
                .then((res) => {
                    showNotification(res && res.offline ? "Sin conexión: eliminación guardada localmente, se aplicará al reconectar." : "Empleado removido.");
                    logAuditoria('Eliminar Empleado', emp ? `${emp.name} (${emp.cedula})` : `ID: ${id}`);
                });
        }
    }
}

function handleTransactionAction(e) {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;

    if (action === 'show-trans') {
        const emp = payrollTransactions.find(x => x.id === id);
        if (!emp) return;
        transaccionModalActiva = emp;
        const cal = calculatePayroll(emp);
        const tagCicloCompleto = (emp.corteQuincena === "15") ? "1ra Q" : "2da Q";
        const fechaLimpia = emp.fechaProcesado;

        document.getElementById('lbl-main-title').innerText = `Volante Oficial - ${tagCicloCompleto}`;
        document.getElementById('lbl-emp-name').innerText = emp.name;
        document.getElementById('lbl-cedula').innerText = emp.cedula;
        document.getElementById('lbl-nss').innerText = emp.nss || '-';
        document.getElementById('lbl-date').innerText = fechaLimpia;
        document.getElementById('lbl-group').innerText = emp.payrollGroup;

        document.getElementById('lbl-days').innerText = `${emp.days} días trabajados`;
        document.getElementById('lbl-bruto-base').innerText = `RD$ ${cal.brutoQuincenal.toLocaleString(undefined, {minimumFractionDigits:2})}`;
        document.getElementById('lbl-sueldo-visible-modal').innerText = `RD$ ${cal.brutoQuincenal.toLocaleString(undefined, {minimumFractionDigits:2})}`;

        document.getElementById('lbl-b-ventas').innerText = `RD$ ${Number(emp.bVentas || 0).toFixed(2)}`;
        document.getElementById('lbl-b-venta-extra').innerText = `RD$ ${Number(emp.bVentaExtra || 0).toFixed(2)}`;
        document.getElementById('lbl-b-extra-editable').innerText = `RD$ ${Number(emp.bExtraEditable || 0).toFixed(2)}`;

        document.getElementById('lbl-b-extra').innerText = `RD$ ${(Number(emp.bExtra || 0) + cal.bonoCompensacionQuincena).toFixed(2)}`;
        document.getElementById('lbl-b-regalia').innerText = `RD$ ${Number(emp.bRegalia || 0).toFixed(2)}`;
        document.getElementById('lbl-b-vacaciones').innerText = `RD$ ${Number(emp.bVacaciones || 0).toFixed(2)}`;
        document.getElementById('lbl-total-ganancias').innerText = `RD$ ${cal.brutoTotalQuincena.toLocaleString(undefined, {minimumFractionDigits:2})}`;

        document.getElementById('lbl-d-afp').innerText = `RD$ ${cal.afpMonto.toFixed(2)}`;
        document.getElementById('lbl-d-sfs').innerText = `RD$ ${cal.sfsMonto.toFixed(2)}`;
        document.getElementById('lbl-d-cxc').innerText = `RD$ ${Number(emp.cxc || 0).toFixed(2)}`;
        document.getElementById('lbl-total-deducciones').innerText = `RD$ ${cal.totalDeducciones.toLocaleString(undefined, {minimumFractionDigits:2})}`;

        animateNumberCurrency(document.getElementById('lbl-neto-final'), cal.netoQuincenal);
        document.getElementById('lbl-table-date').innerText = fechaLimpia;
        document.getElementById('lbl-table-monto').innerText = `RD$ ${cal.netoQuincenal.toLocaleString(undefined, {minimumFractionDigits:2})}`;
        document.getElementById('lbl-table-nota').innerText = emp.notaPago;

        const modalEl = document.getElementById('invoice-modal');
        modalEl.style.display = 'flex';
        requestAnimationFrame(() => modalEl.classList.add('open'));
    } else if (action === 'delete-trans') {
        const trans = payrollTransactions.find(x => x.id === id);
        if (confirm("¿Deseas anular esta transacción de pago?")) {
            triggerProgressAnimation();
            dbRemoveSafe(`nomina_discomsa/${id}`)
                .then((res) => {
                    showNotification(res && res.offline ? "Sin conexión: anulación guardada localmente, se aplicará al reconectar." : "Transacción eliminada de la base de datos.");
                    logAuditoria('Anular Transacción', trans ? `${trans.name} (${trans.cedula})` : `ID: ${id}`);
                });
        }
    }
}

function handleBulkDeleteAction(e) {
    const action = e.target.value;
    if (action === 'delete-selected') {
        const checkedBoxes = document.querySelectorAll('.cb-select-pago:checked');
        if (checkedBoxes.length === 0) {
            showNotification("Por favor, seleccione al menos una casilla en la tabla para eliminar.", "error");
            e.target.value = "";
            return;
        }

        if (confirm(`¿Está seguro de que desea eliminar las ${checkedBoxes.length} transacciones seleccionadas de la base de datos?`)) {
            triggerProgressAnimation();
            let deletedCount = 0;
            const promises = [];

            checkedBoxes.forEach(cb => {
                const id = cb.dataset.id;
                const deletePromise = dbRemoveSafe(`nomina_discomsa/${id}`)
                    .then(() => {
                        deletedCount++;
                    });
                promises.push(deletePromise);
            });

            Promise.all(promises).then(() => {
                showNotification(`Se eliminaron ${deletedCount} transacciones exitosamente.`);
                logAuditoria('Eliminación Masiva de Transacciones', `${deletedCount} registros eliminados`);
                const mainCheckbox = document.getElementById('th-select-all');
                if (mainCheckbox) mainCheckbox.checked = false;
            });
        }
    }
    e.target.value = "";
}

function handleBulkDeleteMaster() {
    if (masterEmployees.length === 0) {
        showNotification("No existen empleados en el maestro para eliminar.", "error");
        return;
    }
    if (confirm(`⚠️ CONTROL CRÍTICO: ¿Está completamente seguro de que desea eliminar los ${masterEmployees.length} empleados de la lista maestra en Firebase simultáneamente?`)) {
        triggerProgressAnimation();
        const totalPrevio = masterEmployees.length;
        dbRemoveSafe('empleados_maestro')
            .then((res) => {
                showNotification(res && res.offline ? "Sin conexión: eliminación masiva guardada localmente, se aplicará al reconectar." : "Limpieza completa: Todos los empleados maestros fueron eliminados.");
                logAuditoria('Eliminación Masiva de Empleados', `${totalPrevio} empleados eliminados`);
            });
    }
}

function resetMasterForm() {
    document.getElementById('master-employee-form').reset();
    document.getElementById('master-emp-id').value = '';
    document.getElementById('wrapper-custom-salary').classList.add('hidden');
    document.getElementById('master-custom-salary').removeAttribute('required');
    document.getElementById('master-fecha-ingreso').value = '';
    document.getElementById('master-sueldo-nominal').value = '';
    document.getElementById('master-sueldo-base').value = '';
    document.getElementById('btn-save-master').innerText = 'Guardar en Base de Datos';
    document.getElementById('btn-cancel-master').classList.add('hidden');
}

function closeModal() {
    const modal = document.getElementById('invoice-modal');
    modal.classList.remove('open');
    setTimeout(() => { modal.style.display = 'none'; }, 250);
    transaccionModalActiva = null;
}

function populateGroupFilter() {
    const filter = document.getElementById('report-group-filter');
    if (!filter) return;
    const val = filter.value;
    const groups = Array.from(new Set(payrollTransactions.map(e => e.payrollGroup))).sort();
    filter.innerHTML = '<option value="Todos">Todos los Grupos</option>' + groups.map(g => `<option value="${g}">${g}</option>`).join('');
    filter.value = val || 'Todos';
}

/* ==========================================================================
   MÓDULO: VACACIONES
   ========================================================================== */
function syncFirebaseVacaciones() {
    if (!navigator.onLine) {
        const cache = leerCacheLocal('vacaciones_discomsa');
        if (cache !== null) aplicarDatosVacaciones(cache);
    }
    onValue(ref(db, 'vacaciones_discomsa'), (snapshot) => {
        const data = snapshot.val();
        guardarCacheLocal('vacaciones_discomsa', data);
        aplicarDatosVacaciones(data);
    });
}

function aplicarDatosVacaciones(data) {
    vacacionesRegistros = [];
    if (data) {
        Object.keys(data).forEach(key => vacacionesRegistros.push({ id: key, ...data[key] }));
    }
    renderVacacionesTable();
    actualizarSaldoVacaciones();
}

function actualizarSaldoVacaciones() {
    const empId = document.getElementById('vac-empleado').value;
    const infoBox = document.getElementById('vac-saldo-info');
    if (!empId) {
        infoBox.classList.add('hidden');
        return;
    }
    const emp = masterEmployees.find(x => x.id === empId);
    if (!emp) return;

    const diasTomados = vacacionesRegistros
        .filter(v => v.empId === empId)
        .reduce((acc, v) => acc + Number(v.dias || 0), 0);

    const saldo = calcularDiasVacacionesDisponibles(emp.fechaIngreso, diasTomados);

    if (!emp.fechaIngreso) {
        infoBox.innerHTML = `⚠️ Este empleado no tiene <strong>Fecha de Ingreso</strong> registrada. Edítalo en "Administrar Empleados" para calcular el saldo automáticamente.`;
    } else {
        infoBox.innerHTML = `Antigüedad: <strong>${saldo.aniosServicio} año(s)</strong> · Acumulados: <strong>${saldo.diasAcumulados.toFixed(1)} días</strong> · Tomados: <strong>${diasTomados.toFixed(1)} días</strong> · Disponibles: <strong style="color:${saldo.diasDisponibles >= 0 ? 'var(--success-green)' : 'var(--danger-red)'}">${saldo.diasDisponibles.toFixed(1)} días</strong>`;
    }
    infoBox.classList.remove('hidden');
}

function saveVacacion(e) {
    e.preventDefault();
    const btn = document.getElementById('btn-save-vacacion');
    const empId = document.getElementById('vac-empleado').value;
    const emp = masterEmployees.find(x => x.id === empId);
    if (!emp) {
        showNotification("Seleccione un empleado válido.", "error");
        return;
    }
    const fechaInicio = document.getElementById('vac-fecha-inicio').value;
    const fechaFin = document.getElementById('vac-fecha-fin').value;
    const diasCalculados = Math.round((new Date(fechaFin) - new Date(fechaInicio)) / (1000 * 60 * 60 * 24)) + 1;

    if (diasCalculados <= 0) {
        showNotification("La fecha final debe ser posterior o igual a la fecha de inicio.", "error");
        return;
    }

    setButtonLoading(btn, true, 'Guardando...');
    triggerProgressAnimation();

    const registro = {
        empId,
        name: emp.name,
        cedula: emp.cedula,
        fechaInicio,
        fechaFin,
        dias: diasCalculados,
        fechaRegistro: new Date().toLocaleString('es-DO')
    };

    dbPushSafe('vacaciones_discomsa', registro)
        .then((res) => {
            showNotification(res && res.offline ? `Sin conexión: vacaciones guardadas localmente, se sincronizarán al reconectar.` : `Vacaciones de ${diasCalculados} día(s) registradas para ${emp.name}.`);
            logAuditoria('Vacaciones Registradas', `${emp.name} - ${diasCalculados} día(s) (${fechaInicio} a ${fechaFin})`);
            document.getElementById('vacaciones-form').reset();
            actualizarSaldoVacaciones();
        })
        .finally(() => setButtonLoading(btn, false));
}

function renderVacacionesTable() {
    const tbody = document.querySelector('#vacaciones-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '';
    tbody.classList.remove('rows-animated');
    if (vacacionesRegistros.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="cell-nolabel" style="text-align:center; justify-content:center; color:var(--text-secondary);">Sin registros de vacaciones.</td></tr>`;
        return;
    }
    [...vacacionesRegistros].reverse().forEach(v => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td data-label="Empleado"><strong>${v.name}</strong></td><td data-label="Del">${v.fechaInicio}</td><td data-label="Al">${v.fechaFin}</td><td data-label="Días">${v.dias}</td>`;
        tbody.appendChild(tr);
    });
    void tbody.offsetWidth;
    tbody.classList.add('rows-animated');
}

/* ==========================================================================
   MÓDULO: LICENCIAS Y PERMISOS
   ========================================================================== */
function syncFirebaseLicencias() {
    if (!navigator.onLine) {
        const cache = leerCacheLocal('licencias_discomsa');
        if (cache !== null) aplicarDatosLicencias(cache);
    }
    onValue(ref(db, 'licencias_discomsa'), (snapshot) => {
        const data = snapshot.val();
        guardarCacheLocal('licencias_discomsa', data);
        aplicarDatosLicencias(data);
    });
}

function aplicarDatosLicencias(data) {
    licenciasRegistros = [];
    if (data) {
        Object.keys(data).forEach(key => licenciasRegistros.push({ id: key, ...data[key] }));
    }
    renderLicenciasTable();
}

function saveLicencia(e) {
    e.preventDefault();
    const btn = document.getElementById('btn-save-licencia');
    const empId = document.getElementById('lic-empleado').value;
    const emp = masterEmployees.find(x => x.id === empId);
    if (!emp) {
        showNotification("Seleccione un empleado válido.", "error");
        return;
    }
    const tipo = document.getElementById('lic-tipo').value;
    const fechaInicio = document.getElementById('lic-fecha-inicio').value;
    const fechaFin = document.getElementById('lic-fecha-fin').value;
    const motivo = document.getElementById('lic-motivo').value.trim() || '--';
    const diasCalculados = Math.round((new Date(fechaFin) - new Date(fechaInicio)) / (1000 * 60 * 60 * 24)) + 1;

    if (diasCalculados <= 0) {
        showNotification("La fecha final debe ser posterior o igual a la fecha de inicio.", "error");
        return;
    }

    setButtonLoading(btn, true, 'Guardando...');
    triggerProgressAnimation();

    const registro = {
        empId,
        name: emp.name,
        cedula: emp.cedula,
        tipo,
        fechaInicio,
        fechaFin,
        dias: diasCalculados,
        motivo,
        fechaRegistro: new Date().toLocaleString('es-DO')
    };

    dbPushSafe('licencias_discomsa', registro)
        .then((res) => {
            showNotification(res && res.offline ? `Sin conexión: licencia guardada localmente, se sincronizará al reconectar.` : `Licencia (${tipo}) de ${diasCalculados} día(s) registrada para ${emp.name}.`);
            logAuditoria('Licencia Registrada', `${emp.name} - ${tipo} - ${diasCalculados} día(s)`);
            document.getElementById('licencia-form').reset();
        })
        .finally(() => setButtonLoading(btn, false));
}

function renderLicenciasTable() {
    const tbody = document.querySelector('#licencias-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '';
    tbody.classList.remove('rows-animated');
    if (licenciasRegistros.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="cell-nolabel" style="text-align:center; justify-content:center; color:var(--text-secondary);">Sin licencias registradas.</td></tr>`;
        return;
    }
    [...licenciasRegistros].reverse().forEach(l => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td data-label="Empleado"><strong>${l.name}</strong></td><td data-label="Tipo">${l.tipo}</td><td data-label="Del">${l.fechaInicio}</td><td data-label="Al">${l.fechaFin}</td><td data-label="Días">${l.dias}</td>`;
        tbody.appendChild(tr);
    });
    void tbody.offsetWidth;
    tbody.classList.add('rows-animated');
}

/* ==========================================================================
   MÓDULO: HORAS EXTRAS
   ========================================================================== */
function syncFirebaseHorasExtra() {
    if (!navigator.onLine) {
        const cache = leerCacheLocal('horas_extra_discomsa');
        if (cache !== null) aplicarDatosHorasExtra(cache);
    }
    onValue(ref(db, 'horas_extra_discomsa'), (snapshot) => {
        const data = snapshot.val();
        guardarCacheLocal('horas_extra_discomsa', data);
        aplicarDatosHorasExtra(data);
    });
}

function aplicarDatosHorasExtra(data) {
    horasExtraRegistros = [];
    if (data) {
        Object.keys(data).forEach(key => horasExtraRegistros.push({ id: key, ...data[key] }));
    }
    renderHorasExtraTable();
}

function saveHorasExtra(e) {
    e.preventDefault();
    const btn = document.getElementById('btn-save-horas-extra');
    const empId = document.getElementById('he-empleado').value;
    const emp = masterEmployees.find(x => x.id === empId);
    if (!emp) {
        showNotification("Seleccione un empleado válido.", "error");
        return;
    }
    const recargo = parseFloat(document.getElementById('he-tipo').value);
    const etiquetaRecargo = recargo === 1 ? 'Feriado/Descanso (+100%)' : 'Diurna/Nocturna (+35%)';
    const fecha = document.getElementById('he-fecha').value;
    const horas = parseFloat(document.getElementById('he-horas').value);

    if (isNaN(horas) || horas <= 0) {
        showNotification("La cantidad de horas debe ser mayor a cero.", "error");
        return;
    }

    setButtonLoading(btn, true, 'Guardando...');
    triggerProgressAnimation();

    const valorHoraOrdinaria = calcularValorHoraOrdinaria(emp);
    const monto = round(horas * valorHoraOrdinaria * (1 + recargo));

    const registro = {
        empId,
        name: emp.name,
        cedula: emp.cedula,
        fecha,
        horas,
        recargo,
        etiquetaRecargo,
        valorHoraOrdinaria,
        monto,
        fechaRegistro: new Date().toLocaleString('es-DO')
    };

    dbPushSafe('horas_extra_discomsa', registro)
        .then((res) => {
            showNotification(res && res.offline ? `Sin conexión: horas extras guardadas localmente, se sincronizarán al reconectar.` : `Horas extras registradas: RD$ ${monto.toFixed(2)} para ${emp.name}.`);
            logAuditoria('Horas Extras Registradas', `${emp.name} - ${horas}h (${etiquetaRecargo}) - RD$ ${monto.toFixed(2)}`);
            document.getElementById('horas-extra-form').reset();
        })
        .finally(() => setButtonLoading(btn, false));
}

function renderHorasExtraTable() {
    const tbody = document.querySelector('#horas-extra-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '';
    tbody.classList.remove('rows-animated');
    if (horasExtraRegistros.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="cell-nolabel" style="text-align:center; justify-content:center; color:var(--text-secondary);">Sin horas extras registradas.</td></tr>`;
        return;
    }
    [...horasExtraRegistros].reverse().forEach(h => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td data-label="Empleado"><strong>${h.name}</strong></td><td data-label="Fecha">${h.fecha}</td><td data-label="Horas">${h.horas}</td><td data-label="Recargo">${h.etiquetaRecargo}</td><td data-label="Monto">RD$ ${Number(h.monto).toFixed(2)}</td>`;
        tbody.appendChild(tr);
    });
    void tbody.offsetWidth;
    tbody.classList.add('rows-animated');
}

/* ==========================================================================
   MÓDULO: CONFIGURACIÓN DE IMPUESTOS RD
   ========================================================================== */
function syncFirebaseConfigImpuestos() {
    if (!navigator.onLine) {
        const cache = leerCacheLocal('config_impuestos_rd');
        if (cache !== null) aplicarDatosConfigImpuestos(cache);
    }
    onValue(ref(db, 'config_impuestos_rd'), (snapshot) => {
        const data = snapshot.val();
        guardarCacheLocal('config_impuestos_rd', data);
        aplicarDatosConfigImpuestos(data);
    });
}

function aplicarDatosConfigImpuestos(data) {
    if (data) {
        configImpuestosRD = {
            afp: Number(data.afp) || 2.87,
            sfs: Number(data.sfs) || 3.04,
            infotep: Number(data.infotep) || 1,
            tssFijoQ2: Number(data.tssFijoQ2) || TSS_FIJA_PAGO_30
        };
    }
    document.getElementById('cfg-afp').value = configImpuestosRD.afp;
    document.getElementById('cfg-sfs').value = configImpuestosRD.sfs;
    document.getElementById('cfg-infotep').value = configImpuestosRD.infotep;
    document.getElementById('cfg-tss-fijo-q2').value = configImpuestosRD.tssFijoQ2;
    // Refresca vistas que dependen de las tasas de impuestos
    renderActiveTable();
    renderHistoryTable();
    renderReport();
}

function saveConfigImpuestos(e) {
    e.preventDefault();
    const btn = document.getElementById('btn-save-config-impuestos');
    const status = document.getElementById('cfg-impuestos-status');

    const nuevaConfig = {
        afp: parseFloat(document.getElementById('cfg-afp').value) || 2.87,
        sfs: parseFloat(document.getElementById('cfg-sfs').value) || 3.04,
        infotep: parseFloat(document.getElementById('cfg-infotep').value) || 1,
        tssFijoQ2: parseFloat(document.getElementById('cfg-tss-fijo-q2').value) || TSS_FIJA_PAGO_30
    };

    setButtonLoading(btn, true, 'Guardando...');
    triggerProgressAnimation();

    dbSetSafe('config_impuestos_rd', nuevaConfig)
        .then((res) => {
            showNotification(res && res.offline ? "Sin conexión: configuración guardada localmente, se sincronizará al reconectar." : "Configuración de impuestos RD actualizada.");
            logAuditoria('Configuración de Impuestos Actualizada', `AFP ${nuevaConfig.afp}% · SFS ${nuevaConfig.sfs}% · INFOTEP ${nuevaConfig.infotep}%`);
            status.innerText = `✅ Última actualización: ${new Date().toLocaleString('es-DO')}`;
        })
        .finally(() => setButtonLoading(btn, false));
}

/* ==========================================================================
   MÓDULO: BITÁCORA DE AUDITORÍA
   ========================================================================== */
function syncFirebaseAuditoria() {
    if (!navigator.onLine) {
        const cache = leerCacheLocal('auditoria_discomsa');
        if (cache !== null) aplicarDatosAuditoria(cache);
    }
    onValue(ref(db, 'auditoria_discomsa'), (snapshot) => {
        const data = snapshot.val();
        guardarCacheLocal('auditoria_discomsa', data);
        aplicarDatosAuditoria(data);
    });
}

function aplicarDatosAuditoria(data) {
    auditoriaRegistros = [];
    if (data) {
        Object.keys(data).forEach(key => auditoriaRegistros.push({ id: key, ...data[key] }));
    }
    renderAuditoriaTable();
}

function renderAuditoriaTable() {
    const tbody = document.querySelector('#auditoria-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '';
    tbody.classList.remove('rows-animated');
    if (auditoriaRegistros.length === 0) {
        tbody.innerHTML = `<tr><td colspan="3" class="cell-nolabel" style="text-align:center; justify-content:center; color:var(--text-secondary);">Sin actividad registrada todavía.</td></tr>`;
        return;
    }
    const ordenados = [...auditoriaRegistros].sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 150);
    ordenados.forEach(a => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td data-label="Fecha y Hora" style="font-size:0.75rem; color:#a0a0aa;">${a.timestamp}</td><td data-label="Acción"><strong>${a.accion}</strong></td><td data-label="Detalle">${a.detalle}</td>`;
        tbody.appendChild(tr);
    });
    void tbody.offsetWidth;
    tbody.classList.add('rows-animated');
}
