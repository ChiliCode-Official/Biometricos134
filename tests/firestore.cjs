// Ejecutar únicamente contra un emulador desechable en 127.0.0.1:18134.
// N134_LIBS debe incluir firebase-app.js y firebase-firestore.js (8.10.1) y xlsx.full.min.js.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const host = "http://127.0.0.1:18134";
const project = "demo-n134";
const endpoint = host + "/v1/projects/" + project + "/databases/(default)/documents";
async function seed(id,fields,collection="app_data") {
  const r = await fetch(endpoint+"/"+collection+"/"+id,{method:"PATCH",
    headers:{Authorization:"Bearer owner","Content-Type":"application/json"},body:JSON.stringify({fields})});
  if (!r.ok) throw Error(await r.text());
}
async function run() {
  const reset = await fetch(host+"/emulator/v1/projects/demo-n134/databases/(default)/documents",{method:"DELETE"});
  assert(reset.ok);
  await seed("users",{items:{arrayValue:{values:[{stringValue:"ANA"}]}}});
  await seed("biometrics",{items:{arrayValue:{values:Array.from({length:8},(_,i)=>({
    mapValue:{fields:{biometrico:{integerValue:String(i+1)}}}
  }))}}});
  await seed("email_stats",{count:{integerValue:"199"},resetTimestamp:{integerValue:String(Date.now()+86400000)}});
  const browser = await chromium.launch({channel:"chrome"});
  const errors = [];
  async function client(role) {
    const page = await browser.newPage({serviceWorkers:"block"});
    page.setDefaultTimeout(12000);
    page.on("pageerror",e=>{errors.push(e);console.error(e)});
    page.on("console",m=>{if(m.type()==="error") console.log(m.text().slice(0,300))});
    await page.route("**/*",route=>{
      const u = new URL(route.request().url());
      if (u.origin === host && (u.pathname.startsWith("/google.") || u.pathname.startsWith("/v1/"))) return route.continue();
      const file = path.basename(u.pathname);
      if (["firebase-app.js","firebase-firestore.js","xlsx.full.min.js"].includes(file))
        return route.fulfill({path:path.join(process.env.N134_LIBS,file)});
      if (file === "config.js") return route.fulfill({contentType:"application/javascript",body:
        'const CONFIG={FIREBASE:{projectId:"demo-n134"},EMAILJS:{SERVICE_ID:"test",TEMPLATE_ID:"test",PUBLIC_KEY:"test"}};'});
      if (file === "app.js") return route.fulfill({contentType:"application/javascript",
        body:fs.readFileSync(path.join(root,file),"utf8").replace("const db = firebase.firestore();",
          'const db = firebase.firestore(); db.useEmulator("127.0.0.1",18134);')});
      if (u.hostname === "127.0.0.1" && fs.existsSync(path.join(root,file))) return route.fulfill({path:path.join(root,file)});
      return route.fulfill({contentType:"application/javascript",body:""});
    });
    await page.addInitScript(role=>{
      localStorage.setItem("n134_session",JSON.stringify({role,name:role==="admin"?"Administrador":"ANA"}));
      window.mailCount=0;
      window.emailjs={init(){},async send(){window.mailCount++}};
    },role);
    await page.goto("http://127.0.0.1:18134/index.html");
    await page.waitForFunction(()=>window.manualSync && connected && state.biometrics.length===8);
    return page;
  }
  try {
    const [a,b] = await Promise.all([client("admin"),client("admin")]);
    const request = (p,num,name)=>p.evaluate(([biometrico,usuario])=>sendAction("request",{biometrico,usuario}),[num,name]);
    const results = await Promise.all([request(a,1,"LUIS"),request(b,1,"LUIS")]);
    assert.equal(results.filter(r=>r.success).length,1);
    await b.waitForFunction(()=>state.logs.length===1 && state.users.includes("LUIS"));
    assert(await a.evaluate(async()=> (await sendAction("confirm",{id:state.logs[0].id,biometrico:1})).success));
    await b.waitForFunction(()=>state.biometrics[0].status==="Ocupado");
    assert(await b.evaluate(async()=> (await sendAction("return",{id:state.logs[0].id,biometrico:1})).success));
    await a.waitForFunction(()=>state.biometrics[0].status==="Disponible");
    assert(await a.evaluate(async()=>saveUserChange(null,"MARÍA")));
    await b.waitForFunction(()=>state.users.includes("MARÍA"));
    assert((await request(b,2,"MARÍA")).success);
    await a.waitForFunction(()=>state.biometrics[1].status==="Pendiente");
    assert(await a.evaluate(async()=> (await sendAction("cancel",{id:state.biometrics[1].logId,biometrico:2})).success));
    await a.evaluate(async()=>{
      document.getElementById("ink-biometric").value="1";
      document.getElementById("net-biometric").value="2";
      document.getElementById("net-plan").value="TEST";
      await submitInkLog({preventDefault(){}});
      await submitInternetLog({preventDefault(){}});
    });
    assert.deepEqual(await b.evaluate(()=>[state.inkLogs.length,state.internetLogs.length]),[0,0]);
    await b.evaluate(()=>document.querySelector('[data-target="admin-tab-ink"]').click());
    await b.waitForFunction(()=>connected && state.inkLogs.length===1 && state.internetLogs.length===0);
    await b.evaluate(()=>document.querySelector('[data-target="admin-tab-internet"]').click());
    await b.waitForFunction(()=>state.inkLogs.length===1 && state.internetLogs.length===1 && state.biometrics[1].internet_plan==="TEST");
    const user=await client("user");
    assert.deepEqual(await user.evaluate(()=>{
      const all = state.biometrics;
      return [nextInRotation(0,all),nextInRotation(8,all),nextInRotation(1,all.slice(2)),nextInRotation(2,[])];
    }),[1,1,3,null]);
    assert.equal((await request(user,4,"ANA")).success,false);
    assert((await request(user,2,"ANA")).success);
    await user.waitForFunction(()=>state.biometrics[1].status==="Pendiente");
    assert(await user.evaluate(async()=> (await sendAction("cancel",{id:state.biometrics[1].logId,biometrico:2})).success));
    await user.waitForFunction(()=>state.biometrics[1].status==="Disponible" && getNextSequentialBiometric()===2);
    assert((await request(user,2,"ANA")).success);
    await user.waitForFunction(()=>mailCount===1 && state.emailStats.count===200 && state.biometrics[1].status==="Pendiente");
    assert.equal((await request(user,3,"ANA")).success,false);
    assert(await user.evaluate(async()=> (await sendAction("confirm",{id:state.biometrics[1].logId,biometrico:2})).success));
    assert(await user.evaluate(async()=> (await sendAction("return",{id:state.biometrics[1].logId,biometrico:2})).success));
    assert((await request(user,3,"ANA")).success);
    await b.waitForFunction(()=>state.logs.length===3 && state.biometrics[2].status==="Pendiente");
    assert.equal(await user.evaluate(()=>mailCount),1);
    const download = b.waitForEvent("download");
    await b.evaluate(()=>exportToExcel());
    const xlsx=require(path.join(process.env.N134_LIBS,"xlsx.full.min.js"));
    const book=xlsx.read(fs.readFileSync(await (await download).path()));
    assert.equal(xlsx.utils.sheet_to_json(book.Sheets.LOG_USO).length,3);
    assert.equal(xlsx.utils.sheet_to_json(book.Sheets.LOG_TINTAS).length,1);
    assert.equal(xlsx.utils.sheet_to_json(book.Sheets.LOG_INTERNET)[0].plan,"TEST");
    assert.equal(await a.evaluate(async()=>batchWriteToFirestore("logs",[{id:"LOG-123-"+crypto.randomUUID(),usuario:"ANA",biometrico:5,estado:"Entregado"}])),1);
    await b.waitForFunction(()=>state.logs.length===4);
    await b.context().setOffline(true);
    await b.waitForFunction(()=>!connected);
    assert.equal((await request(b,6,"LUIS")).success,false);
    await b.context().setOffline(false);
    await b.waitForFunction(()=>connected);
    assert.equal(await b.evaluate(()=>state.logs.length),4);
    assert.equal(await b.evaluate(async()=>{try{await loans.doc(state.logs.find(l=>l.biometrico===5).id).delete();return false}catch(e){return e.code==="permission-denied"}}),true);
    // Los registros de Excel sin entrada no deben reaparecer al devolver un préstamo posterior.
    for (let n=1; n<=8; n++) {
      const fields = {biometrico:{integerValue:String(n)},usuario:{stringValue:"ANTIGUO"},estado:{stringValue:"Activo"}};
      await seed("LOG-1600000000000-"+n+"-1",fields,"logs");
      if (n>=4) await seed("LOG-170000000000"+n,{...fields,estado:{stringValue:n===8?"Activo":"Entregado"}},"logs");
    }
    await b.waitForFunction(()=>state.logs.length===17 && state.biometrics[7].status==="Ocupado");
    const occupied = () => b.evaluate(()=>state.biometrics.filter(b=>b.status!=="Disponible").map(b=>b.biometrico));
    assert.deepEqual(await occupied(),[3,8]);
    b.once("dialog",dialog=>dialog.accept());
    await b.evaluate(()=>triggerReturn(state.biometrics[7].logId,8));
    await b.waitForFunction(()=>state.biometrics[7].status==="Disponible");
    await a.waitForFunction(()=>state.logs.length===17 && state.biometrics[7].status==="Disponible");
    await b.reload();
    await b.waitForFunction(()=>connected && state.logs.length===17 && state.biometrics[7].status==="Disponible");
    assert.deepEqual(await occupied(),[3]);
    assert.equal(await b.locator("#stat-available").innerText(),"7");
    assert.equal(await b.locator("#admin-biometrics-grid .card-available").count(),7);
    assert.equal(await b.evaluate(()=>state.logs.find(l=>l.id==="LOG-1700000000008").estado),"Entregado");
    assert((await request(b,8,"LUIS")).success);
    // Emular registros de Excel y un equipo eliminado sin usar datos de producción.
    for (let batch=0; batch<3; batch++) {
      const writes = Array.from({length:400},(_,i)=>({update:{
        name:"projects/demo-n134/databases/(default)/documents/logs/LOG-1500000000000-"+batch+"-"+i,
        fields:{biometrico:{integerValue:i%2?"9":"1"},usuario:{stringValue:"ANTIGUO"},estado:{stringValue:"Activo"}}
      }}));
      const result=await fetch(endpoint+":commit",{method:"POST",
        headers:{Authorization:"Bearer owner","Content-Type":"application/json"},body:JSON.stringify({writes})});
      assert(result.ok);
    }
    await b.waitForFunction(()=>state.logs.length===1218);
    assert(await b.evaluate(()=>saveUserChange(null,"ANTIGUO")));
    assert(await b.evaluate(()=>saveUserChange("ANTIGUO","NUEVO")));
    assert(await b.evaluate(()=>saveUserChange("NUEVO","ANTIGUO")));
    const other=await client("user");
    await other.evaluate(()=>{state.currentUser.name="ANTIGUO"});
    await other.waitForFunction(()=>state.logs.length===1218 && getNextSequentialBiometric()===1);
    assert.equal(await other.evaluate(()=>activeLoans.size),2);
    assert.deepEqual(await other.evaluate(()=>[state.inkLogs.length,state.internetLogs.length]),[0,0]);
    await other.reload();
    await other.waitForFunction(()=>connected && getNextSequentialBiometric()===1);
    await other.evaluate(()=>{state.currentUser.name="ANTIGUO"});
    assert.equal(await other.evaluate(()=>state.logs.length+hiddenHistory),1218);
    assert(await other.evaluate(()=>state.logs.length < 70 && !historyComplete && activeLoans.size===2));
    await b.reload();
    await b.waitForFunction(()=>connected && document.getElementById("stat-total-uses").innerText==="1218");
    console.log("Registros únicos al reabrir:",await b.evaluate(()=>state.logs.length));
    assert(await b.evaluate(()=>state.logs.length < 70 && !historyComplete));
    const reads=[];
    other.on("request",req=>{
      if(req.url().includes(":batchGet")) reads.push(...req.postDataJSON().documents);
    });
    assert((await request(other,1,"ANTIGUO")).success);
    await b.waitForFunction(()=>state.biometrics[0].holder==="ANTIGUO");
    const checked=reads.filter(path=>path.includes("/logs/"));
    assert.equal(checked.length,2);
    assert(!checked.some(path=>path.includes("LOG-1500000000000")));
    console.log("Documentos de préstamo consultados al reservar sobre 1218 registros:",checked.length);
    await b.waitForFunction(()=>state.logs.length+hiddenHistory===1219 && connected);
    assert.equal(await b.evaluate(()=>historyComplete),false);
    const allRows = b.waitForEvent("download");
    await b.evaluate(()=>exportToExcel());
    const exported=xlsx.read(fs.readFileSync(await (await allRows).path()));
    assert.equal(xlsx.utils.sheet_to_json(exported.Sheets.LOG_USO).length,1219);
    assert.equal(xlsx.utils.sheet_to_json(exported.Sheets.LOG_TINTAS).length,1);
    assert.equal(xlsx.utils.sheet_to_json(exported.Sheets.LOG_INTERNET).length,1);
    await b.reload();
    await b.waitForFunction(()=>connected && !historyComplete && state.biometrics[0].holder==="ANTIGUO");
    assert(await b.evaluate(async()=> (await sendAction("cancel",{id:state.biometrics[0].logId,biometrico:1})).success));
    await other.waitForFunction(()=>state.biometrics[0].status==="Disponible" && getNextSequentialBiometric()===1);
    await b.waitForFunction(()=>state.logs.length+hiddenHistory===1218);
    await b.evaluate(()=>window.loadMoreHistory());
    await b.waitForFunction(()=>historyComplete && document.querySelectorAll("#history-tbody tr").length===100);
    await b.evaluate(()=>logout());
    await b.waitForFunction(()=>connected && !state.inkLogs.length && !state.internetLogs.length);
    await b.evaluate(()=>{state.currentUser={role:"admin",name:"Administrador"};return syncAdminHistory(true)});
    await b.waitForFunction(()=>connected && state.inkLogs.length===1 && state.internetLogs.length===1);
    // Importación y búsqueda fuera de las 50 filas visibles.
    await other.reload();
    await other.waitForFunction(()=>connected && !historyComplete);
    const legacyId="LOG-1450000000000-"+crypto.randomUUID();
    assert.equal(await b.evaluate(id=>batchWriteToFirestore("logs",[
      {id,usuario:"ARCHIVO-UNICO",biometrico:5,estado:"Entregado"}
    ]),legacyId),1);
    await other.waitForFunction(()=>connected && historyComplete && state.logs.length===1219);
    await b.waitForFunction(()=>state.logs.length===1219);
    await b.reload();
    await b.waitForFunction(()=>connected && !historyComplete);
    await b.evaluate(()=>{
      const search=document.getElementById("history-search");
      search.value="ARCHIVO-UNICO";
      search.dispatchEvent(new Event("input"));
    });
    await b.waitForFunction(()=>historyComplete && document.querySelector("#history-tbody").textContent.includes("ARCHIVO-UNICO"));
    // En el historial heredado ningún documento tiene createdAt. Simular esa
    // condición en el índice y comprobar que se recuperan las altas posteriores.
    await b.evaluate(()=>{
      const idx=readLoanIndex();
      idx.after=0;
      localStorage.setItem(loanIndexKey,JSON.stringify(idx));
    });
    await b.reload();
    await b.waitForFunction(()=>connected && !historyComplete && activeLoans.size===2);
    assert.equal(await b.evaluate(()=>state.logs.length+hiddenHistory),1219);
    assert.deepEqual(errors,[]);
    console.log("OK: concurrencia, usuarios, préstamos, cancelación, tinta, BAM, correo, Excel, reconexión y reglas");
  } finally { await browser.close(); }
}
run().catch(err=>{console.error(err);process.exitCode=1});
