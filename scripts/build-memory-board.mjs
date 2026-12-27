// 生成 dsh-loom 记忆展板（静态单文件 HTML，内嵌快照数据；双击即可打开）。
// 用法: node scripts/build-memory-board.mjs [out.html]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { redactSensitive } from '../src/lib/governance/redact.js'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DB = path.join(DSH_HOME, 'memory', 'loom.db')
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(here, '../MEMORY-BOARD.html')
const db = new DatabaseSync(DB)
const CST = (ms) => { const d = new Date(Number(ms) + 8 * 3600e3); return d.toISOString().slice(0, 16).replace('T', ' ') }
const rows = db.prepare("SELECT id,kind,category,title,text,score,importance,hits,speaker,directive,created_at,updated_at FROM memory WHERE status='active' ORDER BY created_at DESC").all()
const byId = new Map(rows.map((r) => [r.id, r]))
const edges = db.prepare('SELECT src,dst,relation,weight FROM edge').all().filter((e) => byId.has(e.src) && byId.has(e.dst))
const degree = new Map()
for (const e of edges) {
  degree.set(e.src, (degree.get(e.src) || 0) + 1)
  degree.set(e.dst, (degree.get(e.dst) || 0) + 1)
}
const memories = rows.map((r) => ({
  id: r.id, kind: r.kind, category: r.category || 'digest', title: redactSensitive(r.title || '(无标题)'),
  text: redactSensitive(r.text || ''), score: r.score, importance: r.importance, hits: r.hits || 0,
  speaker: r.speaker || '', directive: r.directive || 0,
  created: CST(r.created_at), createdMs: r.created_at, updated: CST(r.updated_at),
  degree: degree.get(r.id) || 0,
}))
const counts = (sql) => Object.fromEntries(db.prepare(sql).all().map((r) => [r.k, r.n]))
const kinds = counts("SELECT kind k,count(*) n FROM memory WHERE status='active' GROUP BY kind")
const cats = counts("SELECT category k,count(*) n FROM memory WHERE status='active' GROUP BY category")
const stats = {
  active: memories.length,
  superseded: db.prepare("SELECT count(*) n FROM memory WHERE status='superseded'").get().n,
  deleted: db.prepare("SELECT count(*) n FROM memory WHERE status='deleted'").get().n,
  kinds, cats,
  edges: counts('SELECT relation k,count(*) n FROM edge GROUP BY relation'),
  edgeTotal: edges.length,
  embedPending: db.prepare("SELECT count(*) n FROM memory WHERE status='active' AND coalesce(embed_state,'') <> 'ok'").get().n,
  directive: db.prepare("SELECT count(*) n FROM memory WHERE status='active' AND directive=1").get().n,
  lastDream: (() => { const v = db.prepare("SELECT value FROM meta WHERE key='last_dream_at'").get()?.value; return v ? CST(Number(v)) : null })(),
  generatedAt: new Date().toISOString(),
  dbBytes: fs.statSync(DB).size,
}
const payload = JSON.stringify({ stats, memories, edges: edges.map((e) => [e.src, e.dst, e.relation, e.weight]) })
  .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
db.close()

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-loom · 记忆展板</title>
<style>
:root{--bg:#0b111c;--panel:#121c2c;--panel2:#172438;--line:#24364c;--text:#e4edf8;--muted:#8ca0b8;--acc:#69b7ff;--note:#69b7ff;--observation:#5ed6a4;--digest:#e9b55e;--danger:#ff7088;}
*{box-sizing:border-box}html,body{margin:0;padding:0}body{background:radial-gradient(1200px 600px at 20% 0%,#1a2c46 0%,var(--bg) 55%);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.5}
a{color:var(--acc)}.wrap{max-width:1700px;margin:0 auto;padding:22px 24px 40px}
header{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;margin-bottom:16px}
h1{margin:0 0 4px;font-size:26px;letter-spacing:.02em}.sub{color:var(--muted);font-size:12px}
.badge{display:inline-block;padding:1px 7px;border:1px solid var(--line);border-radius:10px;font-size:11px;color:var(--muted);margin-right:4px}
.k-note{color:var(--note)}.k-observation{color:var(--observation)}.k-digest{color:var(--digest)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}
.card{background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.card .n{font-size:24px;font-weight:700}.card .l{font-size:11px;color:var(--muted)}
.mid{display:grid;grid-template-columns:1.15fr .85fr;gap:16px}.panel{background:rgba(18,28,44,.82);border:1px solid var(--line);border-radius:12px;padding:14px}
.panel h2{font-size:14px;margin:0 0 8px;color:#c9d9ec}.small{font-size:12px;color:var(--muted)}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}
input,select{background:#0e1929;border:1px solid var(--line);border-radius:8px;color:var(--text);padding:7px 10px;font-size:13px;outline:none}
input:focus,select:focus{border-color:var(--acc)}#q{flex:1;min-width:220px}
.chips{display:flex;gap:6px;flex-wrap:wrap}.chip{cursor:pointer;border:1px solid var(--line);padding:4px 10px;border-radius:999px;font-size:12px;color:var(--muted);background:#0e1929}.chip.on{background:#1d3a5b;color:#dff2ff;border-color:#386a9c}
.list{max-height:66vh;overflow:auto;display:flex;flex-direction:column;gap:8px;padding-right:4px}
.mem{cursor:pointer;border:1px solid var(--line);background:#0e1928;border-radius:9px;padding:9px 11px}
.mem:hover{border-color:#3c6b99}.mem.sel{border-color:var(--acc);background:#152d46}
.mem .t{font-weight:650;font-size:13px}.mem .x{font-size:12px;color:var(--muted);margin-top:3px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.mem .m{font-size:11px;color:#6f849c;margin-top:4px;display:flex;gap:7px;flex-wrap:wrap}
.linkbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.graphwrap{position:relative}.graphwrap svg{width:100%;height:300px;border:1px solid var(--line);border-radius:8px;background:#0a1320;display:block}
.graphwrap .hint{position:absolute;left:10px;top:8px;font-size:11px;color:#6c8199}
.legend{display:flex;gap:12px;font-size:11px;color:var(--muted);margin-top:6px;flex-wrap:wrap}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px}
.detail{margin-top:12px;border-top:1px solid var(--line);padding-top:12px}.detail .dt{font-size:15px;font-weight:700;word-break:break-word}
.detail .full{white-space:pre-wrap;margin:8px 0;font-size:13px;background:#0b1726;border:1px solid var(--line);border-radius:8px;padding:10px;max-height:230px;overflow:auto}
.relrow{cursor:pointer;display:flex;gap:8px;align-items:baseline;padding:4px 0;border-bottom:1px dashed #1e3045}.relrow:last-child{border:0}
.rel-name{font-size:11px;color:#94b7df;flex:none}.rel-title{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar-h{display:flex;align-items:flex-end;gap:5px;height:70px;margin-top:8px}.bar{flex:1;min-width:8px;background:linear-gradient(180deg,#6cc0ff,#295b92);border-radius:3px 3px 0 0}
.barlabel{font-size:10px;color:var(--muted);text-align:center}.barsrow{display:flex;gap:5px}.barlabels{display:flex;gap:5px;margin-top:3px}
#empty{color:var(--muted);padding:30px;text-align:center}
@media(max-width:1050px){.mid{grid-template-columns:1fr}.list{max-height:55vh}}
</style></head><body><div class="wrap">
<header><div><h1>dsh-loom · 记忆展板</h1><div class="sub">所有 active 记忆的当前快照 · 可搜索 / 筛选 / 看关系 · 离线单文件</div></div><div class="sub" id="headmeta"></div><div><a href="/" onclick="if (history.length &gt; 1) { history.back(); return false; }" style="color:var(--acc);margin-left:14px;white-space:nowrap">← 返回</a></div></header>
<section class="cards" id="cards"></section>
<section class="panel" style="margin-bottom:14px">
  <div class="linkbar" style="justify-content:space-between"><div><span class="badge" id="health"></span><span class="badge" id="dream"></span></div><div class="small" id="gen"></div></div>
  <div class="mid" style="margin-top:10px">
    <div><div class="small" style="margin-bottom:4px">按创建日期（最近 24 天）</div><div id="timeline"></div></div>
    <div><div class="small" style="margin-bottom:4px">score 分布</div><div id="hist"></div><div class="small" style="margin-top:4px" id="histinfo"></div></div>
  </div>
</section>
<div class="toolbar"><input id="q" placeholder="搜索标题 / 正文 / id；例如 UPS、RAG、dsh-loom…"><select id="kind"><option value="">全部类型</option></select><select id="cat"><option value="">全部类别</option></select><select id="sort"><option value="recent">最近更新</option><option value="score">价值分高→低</option><option value="hits">命中次数</option><option value="degree">连接数</option><option value="title">标题</option></select><span class="small" id="cnt"></span></div>
<main class="mid">
  <section class="panel"><h2>记忆列表 <span class="small" id="listhint"></span></h2><div class="list" id="list"></div></section>
  <aside class="panel"><h2>关系图</h2><div class="graphwrap"><svg id="graph" viewBox="0 0 620 320" preserveAspectRatio="xMidYMid meet"></svg><span class="hint" id="ghint"></span></div><div class="legend"><span><i class="dot" style="background:var(--note)"></i>note</span><span><i class="dot" style="background:var(--observation)"></i>observation</span><span><i class="dot" style="background:var(--digest)"></i>digest</span><span>— related</span><span style="color:#69b7ff">— part_of</span><span style="color:#ff9c6c">— supersedes</span></div><div class="detail" id="detail"><div class="small">点一条记忆，看正文、关联与关系图。</div></div></aside>
</main>
<div class="small" style="margin-top:18px">数据来自 ~/.dsh/memory/loom.db 的 active 快照 · 生成器 scripts/build-memory-board.mjs · 无外部资源依赖</div>
</div>
<script>
const DATA = ${payload};
const M = DATA.memories, S = DATA.stats;
const byId = new Map(M.map(m => [m.id, m]));
const adj = new Map();
for (const e of DATA.edges) { const [a,b,rel] = e; if (!adj.has(a)) adj.set(a, []); if (!adj.has(b)) adj.set(b, []); adj.get(a).push([b,rel,'→']); adj.get(b).push([a,rel,'←']); }
const el = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (n) => Number(n).toLocaleString('zh-CN');
const kindLabel = { note:'note', observation:'observation', digest:'digest' };
el('headmeta').textContent = '生成 ' + new Date(S.generatedAt).toLocaleString('zh-CN') + ' · DB ' + (S.dbBytes/1048576).toFixed(1) + ' MB';
el('gen').textContent = 'last_dream: ' + (S.lastDream || '—');
el('health').textContent = 'embed pending ' + S.embedPending + ' · directive ' + S.directive + ' · superseded ' + S.superseded + ' · deleted ' + S.deleted;
el('dream').textContent = 'links ' + S.edgeTotal;
el('cards').innerHTML = [
 ['active memory', S.active], ['note', S.kinds.note || 0], ['observation', S.kinds.observation || 0], ['digest', S.kinds.digest || 0],
 ['关系边', S.edgeTotal], ['related', S.edges.related || 0], ['part_of', S.edges.part_of || 0], ['superseded', S.edges.supersedes || 0],
].map(([l,n]) => '<div class="card"><div class="n">' + fmt(n) + '</div><div class="l">' + l + '</div></div>').join('');

// kinds / categories
for (const [k,n] of Object.entries(S.kinds)) el('kind').insertAdjacentHTML('beforeend','<option value="'+esc(k)+'">'+esc(k)+' ('+n+')</option>');
const catOpts = Object.entries(S.cats).sort((a,b)=>b[1]-a[1]);
for (const [k,n] of catOpts) el('cat').insertAdjacentHTML('beforeend','<option value="'+esc(k)+'">'+esc(k==='null'?'digest':k)+' ('+n+')</option>');
// timeline
(() => { const map = {}; for (const m of M) { const d = m.created.slice(0,10); map[d]=(map[d]||0)+1; } const days = Object.keys(map).sort().slice(-24); const mx=Math.max(1,...days.map(d=>map[d])); el('timeline').innerHTML = '<div class="barsrow">'+days.map(d=>'<div class="bar" title="'+d+' · '+map[d]+'" style="height:'+Math.round(map[d]/mx*68)+'px"></div>').join('')+'</div><div class="barlabels">'+days.map(d=>'<div class="barlabel" style="flex:1">'+d.slice(5)+'</div>').join('')+'</div>'; })();
// hist
(() => { const b=[0,0,0,0,0,0,0]; for (const m of M) { if (m.score==null) continue; const i=Math.max(0,Math.min(6,Math.floor(m.score*10)-3)); b[i]++; } const mx=Math.max(1,...b); const labels=['.3','.4','.5','.6','.7','.8','.9+']; el('hist').innerHTML = '<div class="barsrow">'+b.map((n,i)=>'<div class="bar" title="score '+labels[i]+' · '+n+'" style="height:'+Math.round(n/mx*68)+'px"></div>').join('')+'</div><div class="barlabels">'+labels.map(l=>'<div class="barlabel" style="flex:1">'+l+'</div>').join('')+'</div>'; el('histinfo').textContent = 'NULL: ' + M.filter(m=>m.score==null).length; })();

const state = { q:'', kind:'', cat:'', sort:'recent', sel:null };
let filtered = [];
function applyFilters(){
  const q = state.q.trim().toLowerCase();
  filtered = M.filter(m => {
    if (state.kind && m.kind !== state.kind) return false;
    if (state.cat && (m.category || 'digest') !== state.cat) return false;
    if (q && !((m.title + ' ' + m.text + ' ' + m.id).toLowerCase().includes(q))) return false;
    return true;
  });
  const cmp = { recent:(a,b)=>b.createdMs-a.createdMs, score:(a,b)=>(b.score||0)-(a.score||0), hits:(a,b)=>b.hits-a.hits, degree:(a,b)=>b.degree-a.degree, title:(a,b)=>a.title.localeCompare(b.title,'zh') }[state.sort];
  filtered.sort(cmp);
  el('cnt').textContent = fmt(filtered.length) + ' / ' + fmt(M.length) + ' 条';
  el('listhint').textContent = '（' + Math.min(180, filtered.length) + ' 条）';
  renderList(); renderGraph();
}
function renderList(){
  const box = el('list');
  if (!filtered.length) { box.innerHTML = '<div id="empty">没有匹配的记忆</div>'; return; }
  box.innerHTML = filtered.slice(0,180).map(m => '<div class="mem'+(m.id===state.sel?' sel':'')+'" data-id="'+esc(m.id)+'"><div class="t">'+esc(m.title)+'</div><div class="x">'+esc(m.text.slice(0,180))+'</div><div class="m"><span class="k-'+esc(m.kind)+'">'+esc(kindLabel[m.kind]||m.kind)+'</span><span>'+esc(m.category||'digest')+'</span><span>score '+esc(m.score==null?'—':m.score)+'</span><span>'+esc(m.created.slice(0,10))+'</span>'+(m.hits?'<span>hits '+m.hits+'</span>':'')+(m.degree?'<span>links '+m.degree+'</span>':'')+'</div></div>').join('');
}
function neighborsOf(id){ const seen=new Set(); const out=[]; for (const [bid,rel,dir] of adj.get(id)||[]) { if (seen.has(bid)) continue; seen.add(bid); const b=byId.get(bid); if (!b) continue; out.push({m:b,rel,dir}); } return out.sort((a,b)=>b.m.degree-a.m.degree); }
function renderDetail(){
  const m = byId.get(state.sel);
  if (!m) { el('detail').innerHTML = '<div class="small">点一条记忆，看正文、关联与关系图。</div>'; return; }
  const ns = neighborsOf(m.id);
  el('detail').innerHTML = '<div class="dt">'+esc(m.title)+'</div><div class="m" style="margin:4px 0 0"><span class="badge k-'+esc(m.kind)+'">'+esc(m.kind)+'</span><span class="badge">'+esc(m.category||'digest')+'</span><span class="badge">score '+esc(m.score==null?'—':m.score)+'</span><span class="badge">'+esc(m.id)+'</span></div><div class="full">'+esc(m.text)+'</div><div class="small">created '+esc(m.created)+(m.speaker?' · speaker '+esc(m.speaker):'')+(m.hits?' · hits '+m.hits:'')+(m.directive?' · directive':'')+'</div>'+
   '<h2 style="margin-top:10px">联系 · '+ns.length+'</h2>' + (ns.length? ns.map(x=>'<div class="relrow" data-goto="'+esc(x.m.id)+'"><span class="rel-name">'+esc(x.dir+' '+x.rel)+'</span><span class="rel-title">'+esc(x.m.title)+'</span></div>').join('') : '<div class="small">没有关联边。</div>');
}
function select(id){ state.sel = id; renderList(); renderDetail(); renderGraph(); }
function renderGraph(){
  const svg = el('graph'); const W=620,H=320; let ids = [];
  if (state.sel && byId.has(state.sel)) { ids = [state.sel, ...neighborsOf(state.sel).slice(0,26).map(x=>x.m.id)]; }
  else { ids = [...filtered].sort((a,b)=>b.degree-a.degree).slice(0,32).map(m=>m.id); }
  const set = new Set(ids); const links = []; const deg = new Map(ids.map(id=>[id,0]));
  for (const e of DATA.edges) { if (set.has(e[0]) && set.has(e[1])) { links.push(e); deg.set(e[0], deg.get(e[0])+1); deg.set(e[1], deg.get(e[1])+1); } }
  if (!ids.length) { svg.innerHTML = '<text x="310" y="160" text-anchor="middle" fill="#71859c" font-size="13">没有可显示的关系</text>'; el('ghint').textContent=''; return; }
  const nodes = ids.map((id,i)=>{ const a=Math.PI*2*i/Math.max(1,ids.length); return {id, x: W/2 + Math.cos(a)*(state.sel?id===state.sel?0:130:130) + (i%3)*7, y: H/2 + Math.sin(a)*(state.sel?id===state.sel?0:105:105) + (i%3)*5}; });
  const byn = new Map(nodes.map(n=>[n.id,n]));
  const linkCol = { related:'#5d748b', part_of:'#69b7ff', supersedes:'#ff9c6c', contradicts:'#ff7088', derived_from:'#b58cff' };
  for (let it=0; it<90; it++) {
    for (let i=0;i<nodes.length;i++) for (let j=i+1;j<nodes.length;j++) { const a=nodes[i],b=nodes[j]; let dx=b.x-a.x, dy=b.y-a.y, d=Math.sqrt(dx*dx+dy*dy)||1; const f=Math.min(20, 2600/(d*d)); dx/=d; dy/=d; a.x-=dx*f; a.y-=dy*f; b.x+=dx*f; b.y+=dy*f; }
    for (const e of links) { const a=byn.get(e[0]), b=byn.get(e[1]); if(!a||!b)continue; let dx=b.x-a.x,dy=b.y-a.y,d=Math.sqrt(dx*dx+dy*dy)||1; const f=(d-65)*.028; dx/=d; dy/=d; a.x+=dx*f; a.y+=dy*f; b.x-=dx*f; b.y-=dy*f; }
    for (const n of nodes) { n.x += (W/2-n.x)*.006; n.y += (H/2-n.y)*.006; n.x=Math.max(20,Math.min(W-20,n.x)); n.y=Math.max(16,Math.min(H-16,n.y)); }
  }
  let out='';
  for (const e of links) { const a=byn.get(e[0]), b=byn.get(e[1]); if(!a||!b)continue; const c=linkCol[e[2]]||'#5d748b'; out+='<line x1="'+a.x.toFixed(1)+'" y1="'+a.y.toFixed(1)+'" x2="'+b.x.toFixed(1)+'" y2="'+b.y.toFixed(1)+'" stroke="'+c+'" stroke-width="'+(e[2]==='related'?0.9:1.5)+'" opacity="'+(e[2]==='related'?0.45:0.8)+'"><title>'+esc(e[2])+'</title></line>'; }
  for (const n of nodes) { const m=byId.get(n.id); if(!m)continue; const col=m.kind==='observation'?'#5ed6a4':m.kind==='digest'?'#e9b55e':'#69b7ff'; const r=Math.min(14, 5+Math.sqrt(deg.get(n.id)||0)*1.3); const sel=n.id===state.sel; out+='<g data-id="'+esc(n.id)+'" style="cursor:pointer"><circle cx="'+n.x.toFixed(1)+'" cy="'+n.y.toFixed(1)+'" r="'+r.toFixed(1)+'" fill="'+col+'" opacity="0.9" '+(sel?'stroke="#fff" stroke-width="2"':'')+'><title>'+esc(m.title)+' · '+esc(m.kind)+' · score '+esc(m.score==null?'—':m.score)+'</title></circle>'+(sel||n.id===ids[0]?'<text x="'+(n.x+9).toFixed(1)+'" y="'+(n.y+4).toFixed(1)+'" fill="#dbeaff" font-size="10">'+esc(m.title.slice(0,26))+'</text>':'')+'</g>'; }
  svg.innerHTML=out; el('ghint').textContent = state.sel ? '聚焦：选中记忆 + 1 跳邻居' : '按连接数取前 ' + ids.length + ' 条';
}
el('q').addEventListener('input', (e)=>{state.q=e.target.value; state.sel=null; renderDetail(); applyFilters();});
el('kind').addEventListener('change', (e)=>{state.kind=e.target.value; state.sel=null; renderDetail(); applyFilters();});
el('cat').addEventListener('change', (e)=>{state.cat=e.target.value; state.sel=null; renderDetail(); applyFilters();});
el('sort').addEventListener('change', (e)=>{state.sort=e.target.value; applyFilters();});
el('list').addEventListener('click', (e)=>{const n=e.target.closest('.mem'); if(n) select(n.dataset.id);});
el('detail').addEventListener('click', (e)=>{const n=e.target.closest('[data-goto]'); if(n) select(n.dataset.goto);});
el('graph').addEventListener('click', (e)=>{const n=e.target.closest('g[data-id]'); if(n) select(n.dataset.id);});
const hash = decodeURIComponent(location.hash.slice(1)); if (hash && byId.has(hash)) state.sel = hash;
applyFilters(); renderDetail(); renderGraph();
</script></body></html>
`
fs.writeFileSync(OUT, html, 'utf8')
// 插件设置页的「打开记忆展板」按钮通过宿主 webServer 路由 /dsh-loom-board 读取这里。
const SERVED = path.join(DSH_HOME, 'memory', 'MEMORY-BOARD.html')
fs.writeFileSync(SERVED, html, 'utf8')
console.log(JSON.stringify({ out: OUT, served: SERVED, bytes: Buffer.byteLength(html), active: memories.length, edges: edges.length, stats }))
