// Centro de TARS: aquí vive la clave de Claude. Los celulares se registran solos, el administrador autoriza,
// y cada pregunta pasa por aquí para comprobar el permiso y sumar el gasto de esa persona.
// Necesita: un almacén KV enlazado como TARS, y los secretos CLAUDE_KEY y ADMIN_PASSWORD.
// Para «dile a Claude que…»: los secretos CLAUDE_TASK_URL (la dirección para disparar la tarea) y CLAUDE_TASK_TOKEN (su ficha).

const MODELS = { 'claude-haiku-5-5': [0.10, 0.50, 0.01], 'claude-opus-5-6': [4, 20, 0.20] } // dólares por millón: entrada, salida, caché leída
const MAX_PENDING = 20
const DEFAULT_CAP_CENTS = 500 // tope por persona al mes
const MAX_ERRANDS = 30 // encargos a Claude por persona al día
const TASK_URL = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9_-]+\/fire$/

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
const fail = (status, type, message) => json({ type: 'error', error: { type, message } }, status)
const month = () => new Date().toISOString().slice(0, 7)
const random = (bytes) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')

async function same(a, b) {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))])
  const p = new Uint8Array(x), q = new Uint8Array(y)
  let diff = 0
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i]
  return diff === 0
}

async function users(env) {
  const list = await env.TARS.list({ prefix: 'u:' })
  const all = await Promise.all(list.keys.map((k) => env.TARS.get(k.name, 'json')))
  return all.filter(Boolean)
}

async function byToken(env, token) {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null
  const id = await env.TARS.get('t:' + token)
  return id ? env.TARS.get('u:' + id, 'json') : null
}

export function cost(model, usage) {
  const [i, o, r] = MODELS[model] || MODELS['claude-opus-5-6']
  const u = usage || {}
  const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0
  return Math.floor((u.input_tokens || 0) * i + (u.output_tokens || 0) * o + (u.cache_read_input_tokens || 0) * r + (u.cache_creation_input_tokens || 0) * i * 1.25) + searches * 10000
}

async function register(request, env) {
  let body
  try { body = await request.json() } catch { return fail(400, 'invalid_request_error', 'Falta el nombre') }
  const name = String(body.nombre || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40)
  if (name.length < 2) return fail(400, 'invalid_request_error', 'Falta el nombre')
  const all = await users(env)
  if (all.filter((u) => u.status === 'pendiente').length >= MAX_PENDING) return fail(429, 'rate_limit_error', 'Hay demasiadas solicitudes esperando')
  const user = { id: random(8), name, token: random(32), status: 'pendiente', capCents: DEFAULT_CAP_CENTS, created: Date.now(), spend: {} }
  await env.TARS.put('u:' + user.id, JSON.stringify(user))
  await env.TARS.put('t:' + user.token, user.id)
  return json({ id: user.id, token: user.token, estado: user.status })
}

async function status(request, env) {
  const user = await byToken(env, pass(request))
  if (!user) return fail(401, 'authentication_error', 'No te conozco')
  return json({ estado: user.status, nombre: user.name, topeCentavos: user.capCents, gastoMes: user.spend[month()] || 0 })
}

async function ask(request, env) {
  const user = await byToken(env, pass(request))
  if (!user) return fail(401, 'authentication_error', 'No te conozco')
  if (user.status !== 'autorizado') return fail(403, 'permission_error', 'sin autorizar')
  if ((user.spend[month()] || 0) >= user.capCents * 10000) return fail(403, 'permission_error', 'tope')
  const text = await request.text()
  let model
  try { model = JSON.parse(text).model } catch { return fail(400, 'invalid_request_error', 'Pedido ilegible') }
  if (!MODELS[model]) return fail(400, 'invalid_request_error', 'Modelo no permitido')
  const headers = { 'content-type': 'application/json', 'x-api-key': env.CLAUDE_KEY, 'anthropic-version': request.headers.get('anthropic-version') || '2023-06-01' }
  const beta = request.headers.get('anthropic-beta')
  if (beta) headers['anthropic-beta'] = beta
  const reply = await fetch('https://api.anthropic.com/v1/messages' + new URL(request.url).search, { method: 'POST', headers, body: text })
  const answer = await reply.text()
  if (reply.ok) {
    try {
      const spent = cost(model, JSON.parse(answer).usage)
      const fresh = (await env.TARS.get('u:' + user.id, 'json')) || user
      fresh.spend = { [month()]: ((fresh.spend || {})[month()] || 0) + spent }
      fresh.last = Date.now()
      await env.TARS.put('u:' + user.id, JSON.stringify(fresh))
    } catch { /* si no se pudo contar, la respuesta llega igual */ }
  }
  return new Response(answer, { status: reply.status, headers: { 'content-type': 'application/json' } })
}

// «Leo, dile a Claude que…»: dispara la tarea de Claude del administrador con lo que dictó. Solo quien él marcó.
async function errand(request, env) {
  const user = await byToken(env, pass(request))
  if (!user) return fail(401, 'authentication_error', 'No te conozco')
  if (user.status !== 'autorizado' || !user.errands) return fail(403, 'permission_error', 'sin permiso')
  if (!env.CLAUDE_TASK_TOKEN || !TASK_URL.test(env.CLAUDE_TASK_URL || '')) return fail(503, 'api_error', 'sin tarea')
  const body = await request.json().catch(() => ({}))
  const text = String(body.texto || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, 4000)
  if (text.length < 4) return fail(400, 'invalid_request_error', 'Falta el encargo')
  const day = new Date().toISOString().slice(0, 10)
  const count = (user.errandDay || {})[day] || 0
  if (count >= MAX_ERRANDS) return fail(429, 'rate_limit_error', 'Demasiados encargos hoy')
  // Se cuenta antes de mandar: si dos llegan juntos, ninguno pasa sin contar.
  user.errandDay = { [day]: count + 1 }
  await env.TARS.put('u:' + user.id, JSON.stringify(user))
  const reply = await fetch(env.CLAUDE_TASK_URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.CLAUDE_TASK_TOKEN, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ text: 'Encargo de ' + user.name + ', dictado por voz a su asistente Leo. Puede traer palabras mal oídas:\n' + text }) })
  if (!reply.ok) return fail(502, 'api_error', 'Claude no lo recibió')
  const made = await reply.json().catch(() => ({}))
  return json({ ok: true, sesion: String(made.claude_code_session_url || '') })
}

async function admin(request, env, path) {
  if (!env.ADMIN_PASSWORD || !(await same(request.headers.get('x-admin') || '', env.ADMIN_PASSWORD))) return fail(401, 'authentication_error', 'Contraseña incorrecta')
  if (path === '/admin/api/personas' && request.method === 'GET') {
    const all = await users(env)
    return json(all.sort((a, b) => b.created - a.created).map((u) => ({ id: u.id, nombre: u.name, estado: u.status, topeCentavos: u.capCents, gastoMes: (u.spend || {})[month()] || 0, encargos: !!u.errands, creado: u.created, ultimo: u.last || 0 })))
  }
  const match = path.match(/^\/admin\/api\/personas\/([0-9a-f]{16})$/)
  if (match && request.method === 'POST') {
    const user = await env.TARS.get('u:' + match[1], 'json')
    if (!user) return fail(404, 'not_found_error', 'No existe')
    const body = await request.json().catch(() => ({}))
    if (body.accion === 'borrar') {
      await env.TARS.delete('u:' + user.id)
      await env.TARS.delete('t:' + user.token)
      return json({ ok: true })
    }
    if (body.accion === 'autorizar') user.status = 'autorizado'
    if (body.accion === 'quitar') { user.status = 'sin acceso'; user.errands = false }
    if (body.accion === 'encargos') user.errands = body.si === true && user.status === 'autorizado'
    if (Number.isInteger(body.topeCentavos)) user.capCents = Math.min(Math.max(body.topeCentavos, 0), 10000)
    await env.TARS.put('u:' + user.id, JSON.stringify(user))
    return json({ ok: true })
  }
  return fail(404, 'not_found_error', 'No existe')
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname
    try {
      if (path === '/registro' && request.method === 'POST') return await register(request, env)
      if (path === '/estado' && request.method === 'GET') return await status(request, env)
      if (path === '/v1/messages' && request.method === 'POST') return await ask(request, env)
      if (path === '/encargo' && request.method === 'POST') return await errand(request, env)
      if (path === '/admin' && request.method === 'GET') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'", 'x-frame-options': 'DENY' } })
      if (path.startsWith('/admin/api/')) return await admin(request, env, path)
      return fail(404, 'not_found_error', 'No existe')
    } catch (e) {
      return fail(500, 'api_error', 'El centro tuvo un problema')
    }
  },
}

const PAGE = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Administrador de TARS</title>
<style>body{margin:0;background:#12110d;color:#efe6cf;font:16px system-ui,sans-serif}main{max-width:640px;margin:0 auto;padding:28px 18px}h1{color:#e9c46a;font-size:24px;margin:0 0 4px}p.s{color:#a99f86;margin:0 0 22px}
.card{background:#1c1a14;border:1px solid #3a3424;border-radius:14px;padding:16px;margin:12px 0}.n{font-size:18px;font-weight:600}.d{color:#a99f86;font-size:14px;margin:4px 0 12px}
button{font:inherit;border-radius:10px;border:1px solid #e9c46a;background:transparent;color:#e9c46a;padding:8px 14px;margin:0 8px 6px 0;cursor:pointer}button.f{background:#e9c46a;color:#12110d;font-weight:600}
input{font:inherit;background:#12110d;color:#efe6cf;border:1px solid #3a3424;border-radius:10px;padding:10px;width:100%;box-sizing:border-box;margin-bottom:10px}h2{font-size:16px;color:#a99f86;margin:24px 0 0}</style>
<main><h1>Administrador de TARS</h1><p class="s">Aquí autorizas a tu gente y ves cuánto gasta cada uno.</p><div id="app"></div></main>
<script>
const app=document.getElementById('app');let pass=sessionStorage.getItem('p')||'';
const el=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e};
const money=m=>'$'+(m/1e6).toFixed(2);
async function api(path,body){const r=await fetch('/admin/api/'+path,{method:body?'POST':'GET',headers:{'x-admin':pass,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});if(r.status===401){pass='';sessionStorage.removeItem('p');login('Contraseña incorrecta');throw 0}return r.json()}
function login(msg){app.replaceChildren();const c=el('div','card');const i=el('input');i.type='password';i.placeholder='Tu contraseña de administrador';const b=el('button','f','Entrar');b.onclick=()=>{pass=i.value;sessionStorage.setItem('p',pass);load()};i.onkeydown=e=>{if(e.key==='Enter')b.click()};if(msg)c.append(el('div','d',msg));c.append(i,b);app.append(c)}
function btn(t,f,fn){const b=el('button',f?'f':'',t);b.onclick=fn;return b}
async function act(id,body){await api('personas/'+id,body);load()}
async function load(){let all;try{all=await api('personas')}catch(e){return}app.replaceChildren();
 const groups=[['Esperan tu autorización','pendiente'],['Con acceso','autorizado'],['Sin acceso','sin acceso']];
 if(!all.length)app.append(el('div','card','Todavía nadie ha pedido acceso. Cuando alguien abra su TARS y pida acceso, aparecerá aquí.'));
 for(const [title,state] of groups){const list=all.filter(u=>u.estado===state);if(!list.length)continue;app.append(el('h2','',title));
  for(const u of list){const c=el('div','card');c.append(el('div','n',u.nombre));
   c.append(el('div','d',state==='pendiente'?'Pidió acceso el '+new Date(u.creado).toLocaleString('es'):'Este mes: '+money(u.gastoMes)+' de un tope de '+money(u.topeCentavos*1e4)));
   if(state!=='autorizado')c.append(btn('Autorizar',true,()=>act(u.id,{accion:'autorizar'})));
   if(state==='autorizado'){c.append(btn('Quitar acceso',false,()=>act(u.id,{accion:'quitar'})));c.append(btn('Cambiar tope',false,()=>{const v=prompt('Tope al mes para '+u.nombre+', en dólares',(u.topeCentavos/100).toString());const n=Math.round(parseFloat(v)*100);if(Number.isFinite(n))act(u.id,{topeCentavos:n})}))}
   if(state==='autorizado')c.append(btn(u.encargos?'Quitar encargos a Claude':'Dejar que le encargue a Claude',false,()=>{if(u.encargos||confirm('¿'+u.nombre+' podrá pedirle trabajos a tu Claude desde su Leo?'))act(u.id,{accion:'encargos',si:!u.encargos})}));
   if(state!=='autorizado')c.append(btn('Borrar',false,()=>{if(confirm('¿Borrar a '+u.nombre+'?'))act(u.id,{accion:'borrar'})}));
   app.append(c)}}
}
pass?load():login();setInterval(()=>{if(pass&&document.visibilityState==='visible')load()},30000);
</script></html>`
function pass(request) { return request.headers.get('x-api-key') || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') }
