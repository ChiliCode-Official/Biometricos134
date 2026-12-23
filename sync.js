// Firestore v8, sin persistencia ni cola de escrituras local.
const inventoryRef = db.collection("app_data").doc("biometrics");
const usersRef = db.collection("app_data").doc("users");
const statsRef = db.collection("app_data").doc("email_stats");
const loans = db.collection("logs");
const serverTime = () => firebase.firestore.FieldValue.serverTimestamp();
const openLoan = l => l.estado === "Activo" || l.estado === "Pendiente";
const cleanName = name => name.trim().replace(/\s+/g, " ").toUpperCase();
const findName = (names, name) => names.find(n => cleanName(n) === cleanName(name));
const pending = new Set();
// El historial anterior a las transacciones puede contener salidas sin cerrar.
// Mantener las filas originales para Excel y usar la última operación por equipo.
const latestLoans = new Map();
const activeLoans = new Map();
let inventoryVersion = "";
function inInventory(row, items = state.biometrics) {
  const n = Number(row.biometrico);
  return Number.isInteger(n) && n >= 1 && n <= 8 && items.some(b => Number(b.biometrico) === n);
}
function versionOf(data) {
  return JSON.stringify([data.lastReservation || "", data.lastImport || null]);
}
function indexLoans() {
  latestLoans.clear();
  activeLoans.clear();
  for (let i=state.logs.length-1; i>=0; i--) {
    const row = state.logs[i];
    const n = Number(row.biometrico);
    if (!["Activo","Pendiente","Entregado"].includes(row.estado) || !inInventory(row)) continue;
    if (!latestLoans.has(n)) latestLoans.set(n,row);
    if (isCurrentLoan(row)) activeLoans.set(row.id,row);
  }
}
function isCurrentLoan(row) {
  if (!openLoan(row) || !inInventory(row)) return false;
  // Conservar conflictos reales entre reservas modernas hasta su devolución explícita.
  if (row.createdAt?.toMillis) return true;
  const latest = latestLoans.get(Number(row.biometrico));
  return !latest || latest.id === row.id || compareLogs(row,latest) > 0;
}
// Las altas e importaciones cambian el inventario en la misma transacción.
// Si el listener aún no recibió la nueva versión, no autorizar con datos viejos.
async function serverOpenLoans(tx, inventory) {
  const items = itemsOf(inventory);
  const meta = inventory.data();
  const version = versionOf(meta);
  const stale = () => Error("Cambió la disponibilidad. Revisa el equipo y vuelve a intentar.");
  if (version !== inventoryVersion || !connected) throw stale();
  if (meta.lastReservation && !state.logs.some(l => l.id === meta.lastReservation)) throw stale();
  const candidates = [...activeLoans.values()].filter(row => inInventory(row,items));
  const docs = await Promise.all(candidates.map(row => tx.get(loans.doc(row.id))));
  if (version !== inventoryVersion || !connected) throw stale();
  return docs.filter(d => d.exists).map(d => ({...d.data(),id:d.id})).filter(isCurrentLoan);
}
const sources = {users: usersRef, biometrics: inventoryRef, logs: loans, email: statsRef,
  inkLogs: db.collection("inkLogs"), internetLogs: db.collection("internetLogs")};
let generation = 0, connected = false, stops = [], retry, frame, failures = 0;
let syncAdminHistory = () => {};

function requireServer() {
  if (!navigator.onLine || !connected) throw Error("Espera a que Firebase confirme la conexión.");
}
function itemsOf(doc) {
  const items = doc.data()?.items;
  if (!Array.isArray(items)) throw Error("Revisa app_data/" + doc.id + ". No se inicializaron datos.");
  return items;
}
function logTime(row) {
  if (row.createdAt?.toMillis) return row.createdAt.toMillis();
  const n = Number(row.id.match(/^\w+-(?:NaN-)?(\d+)/)?.[1]);
  if (n && n <= Date.now() + 86400000) return n;
  const date = Date.parse(row.fecha_salida || row.fecha || "");
  return Number.isFinite(date) && date <= Date.now()+86400000 ? date : 0;
}
function compareLogs(a,b) {
  return logTime(a) - logTime(b) || a.id.localeCompare(b.id);
}
function notifyChange(change, row) {
  if (state.currentUser?.role !== "admin" || window.Notification?.permission !== "granted") return;
  if (change.type === "added") fireNotification("Nueva solicitud", row.usuario + " · Biométrico " + row.biometrico);
  else if (change.type === "removed" && row.estado === "Pendiente") fireNotification("Solicitud cancelada", row.usuario);
  else if (change.type === "modified" && row.estado === "Entregado")
    fireNotification("Devolución", "Biométrico " + row.biometrico + " · " + (row.devuelto_por || row.usuario));
}
function applyRows(key, snap, initial) {
  const rows = state[key];
  const read = doc => ({...doc.data(), id:doc.id});
  const changes = initial ? [] : snap.docChanges();
  if (initial || changes.length > 30) {
    state[key] = snap.docs.map(read).sort(compareLogs);
    if (key === "logs") indexLoans();
    return;
  }
  for (const change of changes) {
    const row = read(change.doc);
    if (change.type !== "added") {
      const i = rows.findIndex(r => r.id === row.id);
      if (i >= 0) rows.splice(i,1);
    }
    if (change.type !== "removed") {
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compareLogs(rows[mid],row) < 0) lo = mid + 1;
        else hi = mid;
      }
      rows.splice(lo,0,row);
    }
    if (key === "logs") notifyChange(change,row);
  }
  if (key !== "logs" || !changes.length) return;
  for (const change of changes) {
    const row = read(change.doc);
    const n = Number(row.biometrico);
    if (!inInventory(row)) continue;
    const previous = latestLoans.get(n);
    // Sólo una eliminación requiere buscar la asignación anterior.
    if (change.type === "removed" || !["Activo","Pendiente","Entregado"].includes(row.estado)) {
      indexLoans();
      return;
    }
    activeLoans.delete(row.id);
    if (!previous || compareLogs(previous,row) <= 0) {
      if (previous && !previous.createdAt?.toMillis) activeLoans.delete(previous.id);
      latestLoans.set(n,row);
    }
    if (isCurrentLoan(row)) activeLoans.set(row.id,row);
  }
}
function recalculateBiometricStates() {
  const byNumber = new Map();
  for (const bio of state.biometrics) {
    Object.assign(bio,{status:"Disponible",holder:"",time:"",logId:""});
    byNumber.set(Number(bio.biometrico),bio);
  }
  for (const row of [...activeLoans.values()].sort(compareLogs)) {
    const bio = byNumber.get(Number(row.biometrico));
    if (!bio || (bio.status === "Ocupado" && row.estado === "Pendiente")) continue;
    Object.assign(bio,{status:row.estado === "Activo" ? "Ocupado" : "Pendiente",
      holder:row.usuario,time:row.hora_salida_solicitada || "Al momento",logId:row.id});
  }
}
// Índice local sin nombres ni estados. Siempre verificar las filas en el servidor.
// Los documentos anteriores a createdAt no se pueden consultar por fecha.
const loanIndexKey = "n134-loan-ids-v1:" + CONFIG.FIREBASE.projectId;
let hiddenHistory = 0;
let historyComplete = false;
let expandHistory = null;
function readLoanIndex() {
  try {
    const data = JSON.parse(localStorage.getItem(loanIndexKey));
    if (data && Array.isArray(data.ids) && data.ids.length >= 50 && data.ids.length <= 150 &&
        data.ids.every(id => typeof id === "string" && id && !id.includes("/")) &&
        new Set(data.ids).size === data.ids.length && Number.isSafeInteger(data.hidden) &&
        data.hidden > 0 && Number.isSafeInteger(data.after) && data.after >= 0) return data;
  } catch { /* En navegación privada se puede usar la consulta completa. */ }
  return null;
}
function historyScope(meta) {
  return JSON.stringify([meta.lastImport || null,meta.items.map(b=>Number(b.biometrico)).sort()]);
}
function rememberLoans(meta, previousAfter) {
  // Conservar también las filas anteriores a pendientes que aún se pueden cancelar.
  const ids = new Set([...activeLoans.keys()]);
  const stable = new Set();
  let recent = 0, after = previousAfter;
  for (let i=state.logs.length-1;i>=0;i--) {
    const row = state.logs[i];
    const n = Number(row.biometrico);
    if (row.createdAt?.toMillis) after = Math.max(after, Math.floor(row.createdAt.toMillis()));
    if (row.estado === "Pendiente" || row.id === meta.lastReservation) ids.add(row.id);
    if (row.estado === "Pendiente") continue;
    if (recent++ < 50) ids.add(row.id);
    if (inInventory(row) && !stable.has(n) && ["Activo","Entregado"].includes(row.estado)) {
      stable.add(n);
      ids.add(row.id);
    }
  }
  const hidden = hiddenHistory + state.logs.length - ids.size;
  try {
    if (hidden <= 0 || ids.size > 150) localStorage.removeItem(loanIndexKey);
    else localStorage.setItem(loanIndexKey,JSON.stringify({ids:[...ids],hidden,after,scope:historyScope(meta)}));
  } catch { /* El índice es opcional. */ }
}
async function ensureHistory() {
  if (historyComplete && connected) return true;
  if (historyComplete || !expandHistory) {
    showToast("Espera a que se sincronice Firebase.");
    return false;
  }
  const ok = await expandHistory();
  if (!ok) showToast("Historial sin confirmar. Revisa la conexión.");
  return ok;
}

function stopSync() {
  generation++;
  expandHistory = null;
  historyComplete = false;
  connected = false;
  clearTimeout(retry);
  cancelAnimationFrame(frame);
  frame = null;
  syncAdminHistory = () => {};
  for (const stop of stops.splice(0)) stop();
}
function syncFailure(err) {
  stopSync();
  console.error("Sincronización", err);
  updateConnectionBar("offline", err.code === "permission-denied" ? "Firebase denegó el acceso" :
    err.code ? "Sin conexión con Firebase. Reintentando…" : err.message);
  if (navigator.onLine) retry = setTimeout(startSync, Math.min(30000, 1500 * 2 ** failures++));
}
function startSync(forceFull = false) {
  stopSync();
  if (!navigator.onLine) return updateConnectionBar("offline","Sin conexión. Operaciones pausadas.");
  updateConnectionBar("loading","Sincronizando con Firebase…");
  const current = generation, ready = new Set(), loaded = new Set(), dirty = new Set();
  const watching = new Map();
  stops.push(() => { for (const stop of watching.values()) stop(); });
  let compact = forceFull === true ? null : readLoanIndex();
  if (window.historyLimit > 50 || document.getElementById("history-search")?.value ||
      document.getElementById("analytics-view")?.classList.contains("active")) compact = null;
  const slices = new Map();
  let meta, resolveHistory, loadingHistory, refreshTimer;
  const supplyWaiters = new Set();
  function finishSupplies(ok) {
    for (const resolve of supplyWaiters) resolve(ok);
    supplyWaiters.clear();
  }
  stops.push(() => {
    clearTimeout(refreshTimer);
    finishSupplies(false);
  });
  stops.push(() => resolveHistory?.(false));
  function fullHistory() {
    if (!compact) return;
    clearTimeout(refreshTimer);
    connected = false;
    compact = null;
    for (const [key,stop] of watching) {
      if (!key.startsWith("part:")) continue;
      stop();
      watching.delete(key);
      ready.delete(key);
      loaded.delete(key);
    }
    slices.clear();
    watch("logs");
  }
  expandHistory = () => {
    if (loadingHistory) return loadingHistory;
    if (!connected) return false;
    loadingHistory = new Promise(resolve => { resolveHistory = resolve; });
    updateConnectionBar("loading","Consultando historial completo…");
    fullHistory();
    return loadingHistory;
  };
  function watch(key,query = sources[key]) {
    const stop = query.onSnapshot({includeMetadataChanges:true}, snap => {
      if (generation !== current || watching.get(key) !== stop) return;
      if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) {
        ready.delete(key);
        connected = false;
        updateConnectionBar("loading","Esperando confirmación de Firebase…");
        // El próximo cambio de metadatos puede llegar sin docChanges.
        loaded.delete(key);
        return;
      }
      try {
        const initial = !loaded.has(key);
        if (key === "users") {
          state.users = itemsOf(snap).filter(n => typeof n === "string" && n.trim());
        } else if (key === "biometrics") {
          const items = itemsOf(snap);
          meta = snap.data();
          const changed = items.length !== state.biometrics.length || items.some(b => !inInventory(b));
          state.biometrics = items;
          inventoryVersion = versionOf(snap.data());
          if (changed || initial) indexLoans();
        } else if (key === "email") {
          state.emailStats = emailPeriod(snap.data());
          initEmailJSProgress();
        } else if (key.startsWith("part:")) {
          // El último milisegundo pertenece sólo a la consulta por fecha.
          // Evita dos avisos o aplicar una versión vieja cuando se cruzan respuestas.
          const belongs = doc => key === "part:new" ||
            !(doc.data().createdAt?.toMillis?.() >= compact.after);
          slices.set(key,snap.docs.filter(belongs));
          if (!initial) for (const change of snap.docChanges()) {
            if (belongs(change.doc)) notifyChange(change,{...change.doc.data(),id:change.doc.id});
          }
        } else {
          if (key === "logs") hiddenHistory = 0;
          applyRows(key,snap,initial);
        }
        loaded.add(key);
        ready.add(key);
        dirty.add(key.startsWith("part:") ? "logs" : key);
        if (ready.size !== watching.size) return;
        if (compact && (dirty.has("logs") || dirty.has("biometrics"))) {
          const rows = new Map();
          for (const docs of slices.values()) for (const doc of docs)
            rows.set(doc.id,{...doc.data(),id:doc.id});
          if (historyScope(meta) !== compact.scope) {
            fullHistory();
            return;
          }
          // Inventario y solicitud pueden llegar en dos callbacks de la misma escritura.
          if (meta.lastReservation && !rows.has(meta.lastReservation)) {
            connected = false;
            if (!refreshTimer) refreshTimer = setTimeout(fullHistory,1500);
            return;
          }
          clearTimeout(refreshTimer);
          refreshTimer = null;
          hiddenHistory = compact.hidden;
          state.logs = [...rows.values()].sort(compareLogs);
          indexLoans();
        }
        historyComplete = !compact;
        if (historyComplete) resolveHistory?.(true);
        if (dirty.has("logs") || dirty.has("biometrics")) rememberLoans(meta,compact?.after || 0);
        if (!connected || resolveHistory) updateConnectionBar("online","Sincronizado con Firebase");
        resolveHistory = null;
        connected = true;
        if (ready.has("inkLogs") && ready.has("internetLogs")) finishSupplies(true);
        failures = 0;
        if (frame == null) frame = requestAnimationFrame(() => {
          frame = null;
          if (!connected || current !== generation) return;
          if (dirty.has("users")) {
            if (document.getElementById("manage-users-view")?.classList.contains("active")) renderUserList();
            const input = document.activeElement;
            if (input?.id === "admin-select-user") handleAdminUserSearch({target:input});
            if (input?.id === "user-search") handleUserSearch({target:input});
          }
          if (dirty.has("logs") || dirty.has("biometrics")) {
            recalculateBiometricStates();
            renderBiometrics();
            updateSequentialSuggestion();
          }
          if (state.currentUser?.role === "admin" && [...dirty].some(k => !["email","users"].includes(k))) renderAdminDashboard();
          if (dirty.has("logs") && document.getElementById("analytics-view")?.classList.contains("active")) renderAnalytics();
          dirty.clear();
        });
      } catch (err) { syncFailure(err); }
    }, err => { if (generation === current && watching.get(key) === stop) syncFailure(err); });
    watching.set(key,stop);
  }
  for (const key of ["users","biometrics","email"]) watch(key);
  if (!compact) watch("logs");
  else {
    const id = firebase.firestore.FieldPath.documentId();
    for (let i=0; i<compact.ids.length; i+=10)
      watch("part:"+i,loans.where(id,"in",compact.ids.slice(i,i+10)));
    // Incluir el último milisegundo y deduplicar por ID evita perder empates.
    watch("part:new",loans.where("createdAt",">=",firebase.firestore.Timestamp.fromMillis(compact.after)));
  }
  // Al cambiar de sesión conservar las escuchas comunes, en especial el historial.
  syncAdminHistory = (all = false) => {
    const admin = state.currentUser?.role === "admin";
    if (!admin) finishSupplies(false);
    for (const key of ["inkLogs","internetLogs"]) {
      if (admin) {
        const tab = key === "inkLogs" ? "admin-tab-ink" : "admin-tab-internet";
        if (watching.has(key) || (!all && !document.getElementById(tab)?.classList.contains("active"))) continue;
        connected = false;
        updateConnectionBar("loading","Sincronizando historial administrativo…");
        watch(key);
      } else if (watching.has(key)) {
        watching.get(key)();
        watching.delete(key);
        loaded.delete(key);
        ready.delete(key);
        dirty.delete(key);
        state[key] = [];
      }
    }
    if (!admin && !connected && ready.size === watching.size && !refreshTimer) {
      startSync();
      return false;
    }
    if (all && admin) {
      if (ready.has("inkLogs") && ready.has("internetLogs")) return true;
      return new Promise(resolve => supplyWaiters.add(resolve));
    }
    return false;
  };
  syncAdminHistory();
}
window.manualSync = () => startSync(true);
window.addEventListener("offline",startSync);
window.addEventListener("online",startSync);
window.addEventListener("pageshow", e => { if (e.persisted) startSync(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !connected) startSync();
});

// Las transacciones requieren servidor. Caducar los reintentos antes de preparar escrituras.
async function waitForSync() {
  // Firestore puede emitir fromCache brevemente al confirmar una transacción.
  for (let i=0; navigator.onLine && !connected && i<40; i++)
    await new Promise(resolve => setTimeout(resolve,50));
  requireServer();
}
async function transact(work) {
  await waitForSync();
  const deadline = Date.now() + 15000;
  return db.runTransaction(async tx => {
    if (!navigator.onLine) throw Error("Sin conexión.");
    const result = await work(tx);
    if (!navigator.onLine) throw Error("Sin conexión.");
    if (Date.now() > deadline) throw Error("Tiempo de espera agotado. Vuelve a intentarlo.");
    return result;
  });
}
async function perform(key,work) {
  if (pending.has(key)) return {success:false};
  pending.add(key);
  const timer = setTimeout(() => showToast("Firebase aún no confirma. No repitas la operación.",5000),5000);
  try {
    await waitForSync();
    const result = await work();
    return {success:true,result};
  } catch (err) {
    console.error("Operación",err);
    showToast(err.code === "permission-denied" ? "Firebase denegó el acceso." :
      err.code ? "Operación sin confirmar. Verifica el historial antes de repetir." : err.message,5000);
    return {success:false};
  } finally {
    clearTimeout(timer);
    pending.delete(key);
  }
}
function patchEquipment(tx,doc,num,fields) {
  const items = itemsOf(doc);
  const bio = items.find(b => b.biometrico == num);
  if (!bio) throw Error("El equipo ya no existe.");
  Object.assign(bio,fields);
  tx.update(inventoryRef,{items});
}
async function sendAction(action,p) {
  const admin = state.currentUser?.role === "admin";
  const actor = state.currentUser;
  const num = Number(p.biometrico);
  const supply = action === "logInk" || action === "logInternet";
  const collection = supply ? sources[action === "logInk" ? "inkLogs" : "internetLogs"] : loans;
  const prefix = supply ? (action === "logInk" ? "INK" : "NET") : "LOG";
  const ref = collection.doc(p.id || prefix + "-" + Date.now() + "-" + collection.doc().id);
  const outcome = await perform((supply ? action : "loan") + num, () => transact(async tx => {
    const date = getTodayDateString(), time = getNowTimeString();
    if (!actor || state.currentUser !== actor) throw Error("Inicia sesión.");
    if (supply) {
      if (!admin) throw Error("Acceso de administrador requerido.");
      const doc = await tx.get(inventoryRef);
      if (!itemsOf(doc).some(b => b.biometrico == num)) throw Error("Equipo no encontrado.");
      if (action === "logInternet") patchEquipment(tx,doc,num,{internet_plan:p.plan});
      tx.set(ref,{...p,fecha:date + " " + time,createdAt:serverTime()});
      return;
    }
    if (action === "request") {
      // El SDK web no admite consultas en tx.get. Cada alta y cada importación
      // de préstamos modifica este mismo documento, forzando relectura ante conflicto.
      const inventory = await tx.get(inventoryRef);
      if (!inInventory(p,itemsOf(inventory))) throw Error("Equipo no encontrado.");
      const users = itemsOf(await tx.get(usersRef));
      const name = findName(users,p.usuario);
      if (!name && !admin) throw Error("El usuario ya no está registrado.");
      const open = await serverOpenLoans(tx,inventory);
      if (!admin && open.some(d => cleanName(d.usuario) === cleanName(actor.name)))
        throw Error("Ya tienes un equipo pendiente o activo.");
      if (open.some(d => Number(d.biometrico) === num))
        throw Error("El equipo ya está reservado. Selecciona otro.");
      if (!admin) {
        const lastId = inventory.data().lastReservation;
        const last = lastId && state.logs.find(row => row.id === lastId && inInventory(row));
        const busy = new Set(open.map(d => Number(d.biometrico)));
        const next = nextInRotation(Number(last?.biometrico) || lastAssignedNumber(),
          itemsOf(inventory).filter(b => !busy.has(Number(b.biometrico))));
        if (num !== next) throw Error("Cambió el turno. Revisa el equipo sugerido.");
      }
      if (!name) tx.update(usersRef,{items:[...users,cleanName(p.usuario)]});
      tx.update(inventoryRef,{lastReservation:ref.id});
      tx.set(ref,{biometrico:num,usuario:name || cleanName(p.usuario),fecha_salida:date,
        hora_salida_solicitada:p.hora_salida || "Al momento",hora_salida_real:"",
        fecha_entrada:"",hora_entrada:"",estado:"Pendiente",devuelto_por:"",
        creado_por:admin ? "admin" : "user",createdAt:serverTime()});
      return;
    }
    const row = (await tx.get(ref)).data();
    if (!row || Number(row.biometrico) !== num || !isCurrentLoan({...row,id:ref.id}))
      throw Error("Este préstamo ya cambió. Revisa el historial.");
    if (!admin && cleanName(row.usuario) !== cleanName(actor.name)) throw Error("Este préstamo pertenece a otro usuario.");
    if (action === "return") tx.update(ref,{estado:"Entregado",fecha_entrada:date,hora_entrada:time,devuelto_por:p.usuario_retorno || "Admin"});
    else if (row.estado === "Pendiente" && action === "cancel") {
      const inventory = await tx.get(inventoryRef);
      if (inventory.data().lastReservation === ref.id) {
        const previous = [...state.logs].reverse().find(l => l.id !== ref.id && inInventory(l) && !["Cancelado","Cancelada"].includes(l.estado));
        tx.update(inventoryRef,{lastReservation:previous?.id || ""});
      }
      tx.delete(ref);
    }
    else if (row.estado === "Pendiente" && action === "confirm") tx.update(ref,{estado:"Activo",hora_salida_real:time});
    else throw Error("El préstamo ya no está pendiente.");
  }));
  if (outcome.success && action === "return") {
    // Verificar el documento exacto y recuperar la escucha si no refleja el cambio.
    try {
      const saved = await ref.get({source:"server"});
      if (saved.data()?.estado !== "Entregado") throw Error("Devolución sin confirmar");
      // Dar tiempo al listener antes de forzar la recarga de las colecciones.
      const version = generation;
      setTimeout(() => {
        if (generation === version && activeLoans.has(ref.id)) startSync();
      },1500);
    } catch (err) {
      console.warn("Comprobación de devolución",err);
      startSync();
      showToast("No se pudo verificar la devolución. Revisa el historial antes de repetir.",5000);
      return {success:false};
    }
  }
  if (outcome.success && action === "request" && !admin)
    sendAdminEmail("Nuevo préstamo: Biométrico " + num, p.usuario + " solicita el equipo " + num + " para " + (p.hora_salida || "ahora"));
  return outcome;
}
