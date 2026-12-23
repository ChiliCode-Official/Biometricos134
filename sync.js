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
function indexLoans() {
  latestLoans.clear();
  activeLoans.clear();
  for (let i=state.logs.length-1; i>=0; i--) {
    const row = state.logs[i];
    const n = Number(row.biometrico);
    if (!["Activo","Pendiente","Entregado"].includes(row.estado)) continue;
    if (!latestLoans.has(n)) latestLoans.set(n,row);
    if (isCurrentLoan(row)) activeLoans.set(row.id,row);
  }
}
function isCurrentLoan(row) {
  if (!openLoan(row)) return false;
  // Conservar conflictos reales entre reservas modernas hasta su devolución explícita.
  if (row.createdAt?.toMillis) return true;
  const latest = latestLoans.get(Number(row.biometrico));
  return !latest || latest.id === row.id || compareLogs(row,latest) > 0;
}
async function serverOpenLoans() {
  const snap = await loans.where("estado","in",["Activo","Pendiente"]).get({source:"server"});
  return snap.docs.map(doc => ({...doc.data(),id:doc.id})).filter(isCurrentLoan);
}
const sources = {users: usersRef, biometrics: inventoryRef, logs: loans, email: statsRef,
  inkLogs: db.collection("inkLogs"), internetLogs: db.collection("internetLogs")};
let generation = 0, connected = false, stops = [], retry, frame, failures = 0;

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
function stopSync() {
  generation++;
  connected = false;
  clearTimeout(retry);
  cancelAnimationFrame(frame);
  frame = null;
  for (const stop of stops.splice(0)) stop();
}
function syncFailure(err) {
  stopSync();
  console.error("Sincronización", err);
  updateConnectionBar("offline", err.code === "permission-denied" ? "Firebase denegó el acceso" :
    err.code ? "Sin conexión con Firebase. Reintentando…" : err.message);
  if (navigator.onLine) retry = setTimeout(startSync, Math.min(30000, 1500 * 2 ** failures++));
}
function startSync() {
  stopSync();
  if (!navigator.onLine) return updateConnectionBar("offline","Sin conexión. Operaciones pausadas.");
  updateConnectionBar("loading","Sincronizando con Firebase…");
  const current = generation, ready = new Set(), loaded = new Set(), dirty = new Set();
  for (const [key,ref] of Object.entries(sources)) {
    stops.push(ref.onSnapshot({includeMetadataChanges:true}, snap => {
      if (generation !== current) return;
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
          state.biometrics = itemsOf(snap);
        } else if (key === "email") {
          state.emailStats = emailPeriod(snap.data());
          initEmailJSProgress();
        } else applyRows(key,snap,initial);
        loaded.add(key);
        ready.add(key);
        dirty.add(key);
        if (ready.size !== Object.keys(sources).length) return;
        if (!connected) updateConnectionBar("online","Sincronizado con Firebase");
        connected = true;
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
    }, err => { if (generation === current) syncFailure(err); }));
  }
}
window.manualSync = startSync;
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
      if (!itemsOf(inventory).some(b => b.biometrico == num)) throw Error("Equipo no encontrado.");
      const users = itemsOf(await tx.get(usersRef));
      const name = findName(users,p.usuario);
      if (!name && !admin) throw Error("El usuario ya no está registrado.");
      const open = await serverOpenLoans();
      if (!admin && open.some(d => cleanName(d.usuario) === cleanName(actor.name)))
        throw Error("Ya tienes un equipo pendiente o activo.");
      if (open.some(d => Number(d.biometrico) === num))
        throw Error("El equipo ya está reservado. Selecciona otro.");
      if (!admin) {
        const lastId = inventory.data().lastReservation;
        const last = lastId && (await loans.doc(lastId).get({source:"server"})).data();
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
        const previous = [...state.logs].reverse().find(l => l.id !== ref.id && !["Cancelado","Cancelada"].includes(l.estado));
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
