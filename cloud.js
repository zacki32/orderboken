/* Cloud sync for the Orderboken apps: sign in with Google, keep a copy of
   everything in Firestore under users/<uid>/, and follow it to every phone
   or computer where the same account signs in.

   The phone's own storage stays the main copy: the app works the same with
   no account or no internet, and this file copies changes up and down.
   Each record wins by its last change time (newest wins). Deletions are
   kept as small "deleted" markers so other devices learn about them.

   Usage:
     Cloud.init({
       lists: [{name:"orders", get:()=>orders, set:list=>{orders=list;save()}}],
       docs:  [{name:"catalog", get:()=>catalog, set:v=>{catalog=v;save()}}],
       onRemote(){ render() },          // data came from another device
       onState(s){ ... }                // s.state, s.user, s.pending
     });
     Cloud.changed("orders")            // after every local save
     Cloud.signIn(); Cloud.signOut();
*/
(function(){
"use strict";
const CONFIG={
  apiKey:"AIzaSyA7BCKWwod9S77rmMEvKjvZ6kwB-dHkGcY",
  authDomain:"orderboken-2f377.firebaseapp.com",
  projectId:"orderboken-2f377",
  storageBucket:"orderboken-2f377.firebasestorage.app",
  messagingSenderId:"488307541121",
  appId:"1:488307541121:web:caaa2efec538bdd1eb3980"
};
const BASE=(document.currentScript&&document.currentScript.src||location.href).replace(/[^/]*$/,"");
const MAX=900000; // Firestore documents hold at most 1 MB

const ls={
  get(k,d){try{const v=localStorage.getItem(k);return v==null?d:JSON.parse(v)}catch(e){return d}},
  set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}},
  del(k){try{localStorage.removeItem(k)}catch(e){}}
};
const J=x=>JSON.stringify(x===undefined?null:x);
function hash(s){let h=5381;for(let i=0;i<s.length;i++)h=(h*33^s.charCodeAt(i))>>>0;return s.length+":"+h.toString(36)}
const enc=id=>"r_"+encodeURIComponent(String(id)).replace(/\./g,"%2E");
const dec=s=>{try{return decodeURIComponent(s.slice(2))}catch(e){return s.slice(2)}};

let opts=null, specs=[], auth=null, db=null, user=null, unsubs=[], timers={}, inflight={};
let status={state:"loading",user:null,pending:0};

function report(patch){
  status={...status,...patch};
  try{opts&&opts.onState&&opts.onState({...status})}catch(e){console.error(e)}
}

/* ---- entries: every list record (by id) and every doc is one entry ---- */
function entries(sp){
  const m=new Map();
  if(sp.kind==="doc"){const v=sp.get();if(v!==undefined&&v!==null)m.set(sp.name,v);return m}
  for(const r of sp.get()||[])if(r&&r.id!=null)m.set(String(r.id),r);
  return m;
}
function applyEntries(sp,changes){ // changes: Map id -> value | null (deleted)
  if(sp.kind==="doc"){const v=changes.get(sp.name);if(v!==undefined&&v!==null)sp.set(v);return}
  const cur=(sp.get()||[]).slice(), out=[], done=new Set();
  for(const r of cur){
    const id=r&&r.id!=null?String(r.id):null;
    if(id!=null&&changes.has(id)){done.add(id);const v=changes.get(id);if(v)out.push(v)}
    else out.push(r);
  }
  for(const [id,v] of changes)if(!done.has(id)&&v)out.push(v);
  sp.set(out);
}

/* ---- per-device bookkeeping ----
   seen:  id -> hash of the version this device last saw locally ("DEL" = deleted here)
   times: id -> when it last changed (ms)
   base:  id -> hash of the version known to be in the account (per user) */
const K=(sp,what,uid)=>"cl_"+what+"_"+(uid?uid+"_":"")+sp.name;
function observe(sp){ // notice local edits and stamp them with a time
  const first=ls.get(K(sp,"seen"),null)===null;
  const seen=ls.get(K(sp,"seen"),{}), T=ls.get(K(sp,"t"),{}), now=Date.now(), ids=new Set();
  let dirty=first;
  for(const [id,v] of entries(sp)){
    ids.add(id);const h=hash(J(v));
    if(seen[id]!==h){seen[id]=h;T[id]=first?(Number(v.updated||v.updatedAt||v.created||v.createdAt)||1):now;dirty=true}
  }
  for(const id in seen)if(!ids.has(id)&&seen[id]!=="DEL"){seen[id]="DEL";T[id]=now;dirty=true}
  if(dirty){ls.set(K(sp,"seen"),seen);ls.set(K(sp,"t"),T)}
}

function changed(name){
  const sp=specs.find(s=>s.name===name);if(!sp)return;
  clearTimeout(timers[name]);
  timers[name]=setTimeout(()=>{observe(sp);push(sp)},250);
}

/* ---- upload what the account does not have yet ---- */
async function push(sp){
  if(!user||!db)return;
  const uid=user.uid, seen=ls.get(K(sp,"seen"),{}), T=ls.get(K(sp,"t"),{}), base=ls.get(K(sp,"base",uid),{});
  const vals=entries(sp), coll=sp.kind==="doc"?"meta":sp.name, todo=[];
  for(const id in seen){
    const h=seen[id];
    if(base[id]===h||inflight[sp.name+"/"+id]===h)continue;
    if(h==="DEL"&&base[id]===undefined)continue; // never reached the account: nothing to tell
    if(h==="DEL")todo.push([id,h,{del:true,t:T[id]||Date.now()}]);
    else{const v=vals.get(id);if(v===undefined)continue;const j=J(v);
      if(j.length>MAX){console.warn("Cloud: too big to sync",sp.name,id);continue}
      todo.push([id,h,{j,t:T[id]||Date.now()}])}
  }
  if(!todo.length){settle();return}
  report({state:"syncing",pending:todo.length});
  for(let i=0;i<todo.length;i+=400){
    const part=todo.slice(i,i+400), b=db.batch();
    for(const [id,h,data] of part){
      const ref=sp.kind==="doc"?db.collection("users").doc(uid).collection("meta").doc(sp.name)
                               :db.collection("users").doc(uid).collection(coll).doc(enc(id));
      b.set(ref,data);inflight[sp.name+"/"+id]=h;
    }
    b.commit().then(()=>{
      if(!user||user.uid!==uid)return;
      const bs=ls.get(K(sp,"base",uid),{});
      for(const [id,h] of part){bs[id]=h;if(inflight[sp.name+"/"+id]===h)delete inflight[sp.name+"/"+id]}
      ls.set(K(sp,"base",uid),bs);settle();
    }).catch(e=>{
      for(const [id] of part)delete inflight[sp.name+"/"+id];
      console.warn("Cloud: save failed",e);report({state:"error",error:e&&e.code||String(e)});
    });
  }
}
let settleTimer=null;
function settle(){
  clearTimeout(settleTimer);
  settleTimer=setTimeout(()=>{
    if(!user)return;
    const n=Object.keys(inflight).length;
    report({state:n?(navigator.onLine?"syncing":"offline"):"synced",pending:n});
  },150);
}

/* ---- download what other devices changed ---- */
function listen(sp){
  const uid=user.uid;
  const q=sp.kind==="doc"?db.collection("users").doc(uid).collection("meta").doc(sp.name)
                         :db.collection("users").doc(uid).collection(sp.name);
  const onSnap=snap=>{
    if(!user||user.uid!==uid)return;
    const docs=sp.kind==="doc"?(snap.exists?[snap]:[]):snap.docChanges().filter(c=>c.type!=="removed").map(c=>c.doc);
    if(!docs.length){if(sp.kind!=="doc"||!snap.exists)push(sp);return}
    observe(sp);
    const seen=ls.get(K(sp,"seen"),{}), T=ls.get(K(sp,"t"),{}), base=ls.get(K(sp,"base",uid),{});
    const changes=new Map();
    for(const d of docs){
      if(d.metadata&&d.metadata.hasPendingWrites)continue; // our own write echoing back
      const data=d.data()||{}, id=sp.kind==="doc"?sp.name:dec(d.id);
      const rh=data.del?"DEL":hash(String(data.j||"null")), rt=Number(data.t)||0;
      if(rh===seen[id]){base[id]=rh;if(rt>(T[id]||0))T[id]=rt;continue}
      if(rt>=(T[id]||0)){ // the account's version is newer: take it
        let v=null;
        if(!data.del){try{v=JSON.parse(data.j)}catch(e){continue}}
        if(data.del&&seen[id]===undefined){base[id]=rh;continue}
        changes.set(id,v);seen[id]=rh;base[id]=rh;T[id]=rt;
      } // else: this device has a newer version; push() sends it
    }
    ls.set(K(sp,"seen"),seen);ls.set(K(sp,"t"),T);ls.set(K(sp,"base",uid),base);
    if(changes.size){
      applyEntries(sp,changes);
      try{opts.onRemote&&opts.onRemote(sp.name)}catch(e){console.error(e)}
    }
    push(sp);
  };
  unsubs.push(q.onSnapshot(onSnap,e=>{console.warn("Cloud: listen failed",e);report({state:"error",error:e&&e.code||String(e)})}));
}

function profile(u){return u?{name:u.displayName||"",email:u.email||"",photo:u.photoURL||""}:null}

function startUser(u){
  stopUser();user=u;
  // the phone holds someone else's data (should not happen, sign-out clears it): start clean
  const owner=ls.get("cl_owner",null);
  if(owner&&owner!==u.uid)wipeLocal();
  ls.set("cl_owner",u.uid);
  report({state:"syncing",user:profile(u),error:null});
  for(const sp of specs){observe(sp);listen(sp)}
}
function stopUser(){for(const f of unsubs)try{f()}catch(e){}unsubs=[];inflight={};user=null}
function wipeLocal(){
  for(const sp of specs){
    try{sp.kind==="doc"?(sp.reset?sp.reset():0):sp.set([])}catch(e){console.error(e)}
    ls.del(K(sp,"seen"));ls.del(K(sp,"t"));
  }
  try{opts.onRemote&&opts.onRemote(null)}catch(e){}
}

/* ---- load Firebase from this site (works offline once cached) ---- */
function script(src){return new Promise((ok,no)=>{const s=document.createElement("script");s.src=src;s.onload=ok;s.onerror=()=>no(new Error("load "+src));document.head.appendChild(s)})}
let loading=null;
function boot(){
  if(loading)return loading;
  loading=(async()=>{
    if(!window.firebase){
      await script(BASE+"firebase/firebase-app-compat.js");
      await script(BASE+"firebase/firebase-auth-compat.js");
      await script(BASE+"firebase/firebase-firestore-compat.js");
    }
    const app=firebase.apps.length?firebase.app():firebase.initializeApp(CONFIG);
    auth=app.auth();db=app.firestore();
    try{await db.enablePersistence({synchronizeTabs:true})}catch(e){}
    auth.getRedirectResult().catch(e=>report({state:"error",error:e&&e.code||String(e)}));
    auth.onAuthStateChanged(u=>{if(u)startUser(u);else{stopUser();report({state:"off",user:null,pending:0})}});
  })().catch(e=>{
    loading=null;console.warn("Cloud: could not load",e);
    report({state:"unavailable"});
    window.addEventListener("online",boot,{once:true});
  });
  return loading;
}

async function signIn(){
  await boot();if(!auth)return;
  const p=new firebase.auth.GoogleAuthProvider();p.setCustomParameters({prompt:"select_account"});
  try{await auth.signInWithPopup(p)}
  catch(e){
    const c=e&&e.code||"";
    if(c==="auth/popup-closed-by-user"||c==="auth/cancelled-popup-request")return;
    if(c==="auth/popup-blocked"||c==="auth/operation-not-supported-in-this-environment"||c==="auth/web-storage-unsupported"){await auth.signInWithRedirect(p);return}
    report({state:"error",error:c||String(e)});
  }
}
// signing out removes this account's data from the phone, after making sure the account has it all
async function signOut(){
  if(!auth||!user)return {ok:true};
  for(const sp of specs){clearTimeout(timers[sp.name]);observe(sp);await push(sp)}
  if(!navigator.onLine)return {ok:false,reason:"offline"};
  const done=await Promise.race([db.waitForPendingWrites().then(()=>true),new Promise(r=>setTimeout(()=>r(false),10000))]);
  if(!done)return {ok:false,reason:"offline"};
  const uid=user.uid;
  stopUser();
  await auth.signOut();
  wipeLocal();ls.del("cl_owner");
  for(const sp of specs)ls.del(K(sp,"base",uid));
  try{await db.clearPersistence()}catch(e){}
  report({state:"off",user:null,pending:0});
  return {ok:true};
}

window.addEventListener("online",()=>{if(user){for(const sp of specs)push(sp);settle()}});
window.addEventListener("offline",()=>{if(user)report({state:"offline"})});

window.Cloud={
  init(o){
    opts=o;
    specs=[...(o.lists||[]).map(s=>({...s,kind:"list"})),...(o.docs||[]).map(s=>({...s,kind:"doc"}))];
    for(const sp of specs)observe(sp);
    report({state:"loading"});
    boot();
  },
  changed,signIn,signOut,
  get state(){return {...status}}
};
})();
