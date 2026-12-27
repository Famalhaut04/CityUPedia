// Run with: node --test tools/test-progressive-loading.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const shared = fs.readFileSync(path.join(root, 'assets/shared.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness({ held = false, storage = {} } = {}) {
  const calls = [], pending = [], failOnce = new Set(), elements = new Map();
  let active = 0, maxActive = 0;
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      innerHTML: '', textContent: '', value: '', hidden: false, dataset: {},
      handlers: {}, classList: { toggle() {}, add() {}, remove() {} },
      addEventListener(name, fn) { this.handlers[name] = fn; },
      setAttribute() {}, insertAdjacentElement() {}, querySelector() { return null; }, querySelectorAll() { return []; }
    });
    return elements.get(id);
  }
  const ctx = {
    window: { addEventListener() {}, clearTimeout() {}, setTimeout() {}, location: { search: '', hash: '' } },
    document: { readyState: 'loading', addEventListener() {},
      getElementById: element, querySelector: element, querySelectorAll() { return []; },
      createElement() { return element(Symbol()); }, documentElement: {} },
    localStorage: { getItem: k => storage[k] ?? null, setItem: (k,v) => { storage[k] = v; } },
    console, setTimeout, clearTimeout, URLSearchParams,
    getComputedStyle: () => ({ getPropertyValue: () => '60' }),
    fetch: url => new Promise((resolve, reject) => {
      calls.push(url); active++; maxActive = Math.max(maxActive, active);
      const finish = () => {
        active--;
        if (failOnce.delete(url)) { reject(new Error('simulated network error')); return; }
        try { const value = JSON.parse(fs.readFileSync(path.join(root,url),'utf8')); resolve({ ok: true, json: async () => value }); }
        catch(error) { reject(error); }
      };
      if (held && url !== 'data/courses/index.json') pending.push(finish); else finish();
    })
  };
  vm.createContext(ctx); vm.runInContext(shared,ctx);
  ctx.MSDS = ctx.window.MSDS;
  return {ctx, calls, pending, failOnce, elements, storage, element,
    get maxActive() { return maxActive; },
    async release() { while(pending.length) { pending.splice(0).forEach(fn => fn()); await tick(); } }
  };
}

test('catalogue is usable after one request, with no detail fan-out', async () => {
  const h = harness({held:true}), m=h.ctx.MSDS;
  const data=await m.loadCourseData();
  assert.equal(data.programmes.length,68); assert.equal(data.courses.length,1119);
  assert.deepEqual(h.calls,['data/courses/index.json']);
  const programme=data.courses.filter(c=>c.programmes.includes('MSDS'));
  const loading=m.loadCourseDetails(programme.map(c=>c.code)); await tick();
  assert.equal(h.pending.length,8); assert.ok(programme.some(c=>!c.sections_loaded));
  await h.release(); await loading;
  assert.ok(programme.every(c=>c.sections_loaded && c.reviews_loaded));
  assert.ok(h.calls.every(url=>!url.includes('source-reviews')));
  const count=h.calls.length; await m.loadCourseDetails(programme.map(c=>c.code));
  assert.equal(h.calls.length,count); assert.ok(h.maxActive<=8);
  console.log(`Default programme: ${count} data requests, catalogue ready after 1 (previously 2328).`);
});

test('single-course details load only that course and its cited sources', async () => {
  const h=harness(), m=h.ctx.MSDS;
  const data=await m.loadCourseDetails(['CS6493'],{sources:true});
  assert.equal(data.courses.find(c=>c.code==='CS6493').eligible_sections[0].crn,'15350');
  const resources=h.calls.filter(url=>/^data\/(sections|reviews)\//.test(url));
  assert.deepEqual(resources.sort(),['data/reviews/CS6493.json','data/sections/CS6493.json']);
  const rec=data.courses.find(c=>c.code==='CS6493').recommendation;
  const ids=rec.source_ids || rec.sourceIds || [];
  assert.equal(h.calls.filter(url=>url.includes('source-reviews')).length,ids.length);
});

test('cited excerpts are retained without fetching unrelated sources', async () => {
  const h=harness(),m=h.ctx.MSDS;
  const data=await m.loadCourseDetails(['CS5487'],{sources:true});
  const course=data.courses.find(c=>c.code==='CS5487');
  assert.ok(course.recommendation.source_ids.length>0);
  const expected=course.recommendation.source_ids.map(id=>`data/source-reviews/${id}.json`).sort();
  assert.deepEqual(h.calls.filter(url=>url.includes('source-reviews')).sort(),Array.from(expected));
  assert.ok(data.sourceReviews.cityu_cs_guide.course_reviews.CS5487);
});

test('overlapping calls deduplicate and a failed resource can be retried', async () => {
  const h=harness({held:true}),m=h.ctx.MSDS;
  const url='data/sections/CS6493.json';h.failOnce.add(url);
  const a=m.loadCourseDetails(['CS6493']),b=m.loadCourseDetails(['CS6493']);
  const results=Promise.allSettled([a,b]);await tick();await h.release();
  assert.ok((await results).every(r=>r.status==='rejected'));
  assert.equal(h.calls.filter(u=>u===url).length,1);
  const data=await m.loadCourseData();assert.equal(data.courses.find(c=>c.code==='CS6493').sections_loaded,false);
  const retry=m.loadCourseDetails(['CS6493']);await tick();await h.release();await retry;
  assert.equal(h.calls.filter(u=>u===url).length,2);
  assert.equal(h.calls.filter(u=>u==='data/reviews/CS6493.json').length,1);
});

test('reviews-only views do not request sections; empty sections need no file', async () => {
  const h=harness(),m=h.ctx.MSDS;
  const data=await m.loadCourseData();
  const empty=data.courses.find(c=>c.section_count===0);
  await m.loadCourseDetails(['CS6493'],{sections:false});
  assert.ok(!h.calls.some(url=>url.includes('/sections/')));
  await m.loadCourseDetails([empty.code],{reviews:false});
  assert.ok(!h.calls.some(url=>url.includes('/sections/')));
});

test('planner fills selectors while details are delayed and preserves saved selections', async () => {
  const stored={MSDS:{SemA:{DSC8007:{primaryCrn:'14195',tutorialCrn:null}},SemB:{},Summer:{}}};
  const storage={'CITYU-current-programme':'MSDS','CITYU-planner-selections-v3':JSON.stringify(stored)};
  const h=harness({held:true,storage}),m=h.ctx.MSDS;
  m.createSearchSelect=(slot,config)=>{
    const control={options:[],config,setValue(){},setOptions(options){this.options=options;}};
    slot.control=control;return control;
  };
  vm.runInContext(fs.readFileSync(path.join(root,'assets/planner.js'),'utf8'),h.ctx);
  await tick();
  assert.ok(h.element('college-select').control.options.length>0);
  assert.ok(h.element('programme-select').control.options.length>0);
  assert.match(h.element('course-list').innerHTML,/班次加载中/);
  assert.match(h.element('selected-list').innerHTML,/班次加载中/);
  assert.equal(h.element('export-pdf').disabled,true);
  assert.equal(JSON.parse(storage['CITYU-planner-selections-v3']).MSDS.SemA.DSC8007.primaryCrn,'14195');
  await h.release();
  assert.ok(!h.element('course-list').innerHTML.includes('班次加载中'));
  assert.equal(h.element('export-pdf').disabled,false);
  assert.equal(JSON.parse(storage['CITYU-planner-selections-v3']).MSDS.SemA.DSC8007.primaryCrn,'14195');
});

test('catalogue failure resets the request so navigation can retry', async () => {
  const h=harness(),m=h.ctx.MSDS;
  h.failOnce.add('data/courses/index.json');
  await assert.rejects(m.loadCourseData(),/simulated/);
  const data=await m.loadCourseData();
  assert.equal(data.courses.length,1119);assert.equal(h.calls.length,2);
});

test('completed courses become usable while another course is still pending', async () => {
  const h=harness({held:true}),m=h.ctx.MSDS,progress=[];
  let complete=false;
  const loading=m.loadCourseDetails(['CS6493','CS6535'],{onProgress:course=>progress.push(course.code)}).then(()=>{complete=true;});
  await tick();
  // Resolve only CS6493's sections; its review and the other course remain delayed.
  h.pending.shift()();await tick();
  assert.equal(complete,false);assert.ok(progress.includes('CS6493'));
  const data=await m.loadCourseData();
  assert.equal(data.courses.find(c=>c.code==='CS6493').sections_loaded,true);
  assert.equal(data.courses.find(c=>c.code==='CS6535').sections_loaded,false);
  await h.release();await loading;
});

test('font stylesheets cannot block initial rendering and inline handlers parse', () => {
  for(const name of fs.readdirSync(root).filter(name=>name.endsWith('.html'))) {
    const html=fs.readFileSync(path.join(root,name),'utf8');
    for(const [tag] of html.matchAll(/<link[^>]+href="https:\/\/fonts.googleapis.com\/[^>]+>/g)) {
      assert.match(tag,/media="print"/);
      const handler=tag.match(/onload="([^"]+)"/)[1];
      const link={media:'print'};new Function(handler).call(link);assert.equal(link.media,'all');
    }
  }
});

test('fast programme changes prioritize new requests and cannot repaint the old view', async () => {
  const h=harness({held:true}),m=h.ctx.MSDS;
  m.createSearchSelect=(slot,config)=>{
    const control={options:[],config,setValue(){},setOptions(options){this.options=options;}};
    slot.control=control;return control;
  };
  vm.runInContext(fs.readFileSync(path.join(root,'assets/planner.js'),'utf8'),h.ctx);
  await tick();
  h.element('programme-select').control.config.onChange('MSCS');
  await tick();
  assert.match(h.element('programme-summary-name').textContent,/MSCS/);
  await h.release();
  const data=await m.loadCourseData();
  const codes=[...h.element('course-list').innerHTML.matchAll(/<span class="course-code">([^<]+)</g)].map(match=>match[1]);
  assert.ok(codes.length>0);
  assert.ok(codes.every(code=>data.courses.find(c=>c.code===code).programmes.includes('MSCS')));
  assert.match(h.element('programme-summary-name').textContent,/MSCS/);
  assert.ok(h.maxActive<=8);
});

test('full hydration preserves all course/section totals and corrected CRNs', async () => {
  const h=harness(),m=h.ctx.MSDS,data=await m.loadCourseData();
  await m.loadCourseDetails(data.courses.map(c=>c.code));
  assert.equal(data.courses.filter(c=>c.eligible_sections.length).length,732);
  for(const c of data.courses)assert.equal(c.eligible_sections.length,c.section_count,c.code);
  assert.equal(data.courses.find(c=>c.code==='CS6535').eligible_sections[0].crn,'11661');
});

// 沙箱里创建的数组原型不同，比较前统一转成当前 realm 的数组
const same = (actual, expected) => assert.deepEqual(Array.from(actual), expected);
// ==================== v2.0.2 排课修复与按项目打包加载 ====================
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

test('a programme hydrates from one bundle request instead of one request per course', async () => {
  const h=harness({held:true}),m=h.ctx.MSDS;
  m.createSearchSelect=(slot,config)=>{
    const control={options:[],config,setValue(){},setOptions(options){this.options=options;}};
    slot.control=control;return control;
  };
  vm.runInContext(fs.readFileSync(path.join(root,'assets/planner.js'),'utf8'),h.ctx);
  await tick();
  assert.equal(h.pending.length,1);           // bundle is requested before the catalogue resolves
  await h.release();await tick();await tick();
  const data=await m.loadCourseData();
  assert.ok(data.courses.filter(c=>c.programmes.includes('MSDS')).every(c=>c.sections_loaded&&c.reviews_loaded));
  assert.equal(h.calls.filter(u=>u==='data/bundles/MSDS.json').length,1);
  assert.equal(h.calls.filter(u=>/^data\/(sections|reviews)\//.test(u)).length,0);
  assert.equal(h.calls.length,2);
  assert.ok(!h.element('course-list').innerHTML.includes('班次加载中'));
  console.log(`MSDS with bundle: ${h.calls.length} requests (previously 69).`);
});

test('a missing bundle falls back to per-course files and is not requested again', async () => {
  const h=harness(),m=h.ctx.MSDS,data=await m.loadCourseData();
  h.failOnce.add('data/bundles/NOPE.json');
  await m.loadCourseDetails(['CS6493'],{programme:'NOPE'});
  const course=data.courses.find(c=>c.code==='CS6493');
  assert.equal(course.sections_loaded,true);assert.equal(course.eligible_sections[0].crn,'15350');
  assert.equal(h.calls.filter(u=>u==='data/bundles/NOPE.json').length,1);
  await m.loadCourseDetails(['CS6535'],{programme:'NOPE'});
  assert.equal(h.calls.filter(u=>u==='data/bundles/NOPE.json').length,1);
  assert.equal(data.courses.find(c=>c.code==='CS6535').sections_loaded,true);
});

test('every programme bundle matches the per-course files and the programme course list', () => {
  const index=readJson('data/courses/index.json');
  for(const programme of index.programmes){
    const bundle=readJson(`data/bundles/${programme.code}.json`);
    const courses=index.courses.filter(c=>(c.programmes.length?c.programmes:[index.programme]).includes(programme.code));
    assert.deepEqual(bundle.courses,courses.map(c=>c.code),programme.code);
    for(const course of courses){
      if(course.section_count!==0)assert.deepEqual(bundle.sections[course.code],readJson(`data/sections/${course.code}.json`),`${programme.code} ${course.code}`);
      assert.deepEqual(bundle.reviews[course.code],readJson(`data/reviews/${course.code}.json`),`${programme.code} ${course.code}`);
    }
  }
});

test('sections split into lecture, tutorial/lab and semester', async () => {
  const h=harness(),m=h.ctx.MSDS,data=await m.loadCourseData();
  await m.loadCourseDetails(['IS5411','SS5841','DSC6016','EF5042','CS6527','PH5105','EE5436']);
  const course=(code)=>data.courses.find(c=>c.code===code);
  const is5411=m.splitSections(course('IS5411').eligible_sections,'SemA');
  same(m.uniqueByKey(is5411.primaries).map(s=>s.section),['C61','C62']);
  same(is5411.families,["L"]);assert.equal(is5411.companions.length,4);
  // a course whose sections are all L* keeps them as its main sections
  assert.equal(m.splitSections(course('SS5841').eligible_sections,'SemA').companions.length,0);
  const semA=m.splitSections(course('DSC6016').eligible_sections,'SemA');
  const semB=m.splitSections(course('DSC6016').eligible_sections,'SemB');
  same(semA.primaries.map(s=>s.section+':'+s.day),['C61:M']);
  same(semB.primaries.map(s=>s.crn),['12158','13423']);
  // CS6527 is tagged SemA+SemB but has only Semester A sections; EF5042 now has SemB sections
  assert.equal(m.splitSections(course('CS6527').eligible_sections,'SemB').reference,true);
  assert.equal(m.splitSections(course('EF5042').eligible_sections,'SemB').reference,false);
  assert.equal(semB.reference,false);
  // multi-day codes expand per day without changing the stored rows
  const multi=course('PH5105').eligible_sections.find(s=>s.day.length>1);
  same(m.sectionDays(multi),Array.from(multi.day));
  same(m.sectionMeetings(multi).map(s=>s.day),Array.from(multi.day));
  assert.equal(course('PH5105').eligible_sections.length,course('PH5105').section_count);
  same(m.sectionDays({day:''}),[]);
  assert.equal(m.sectionSemester({date:'31/08/2026 - 28/11/2026'}),'SemA');
  assert.equal(m.sectionSemester({date:'11/01/2027 - 17/04/2027'}),'SemB');
});

test('default section prefers the sections open to the programme', async () => {
  const h=harness(),m=h.ctx.MSDS,data=await m.loadCourseData();
  await m.loadCourseDetails(['DSC5001','CS5285','IS5411','DSC6016']);
  const course=(code)=>data.courses.find(c=>c.code===code);
  const pick=(code,programme,semester)=>m.findSection(course(code),m.makeDefaultSelection(course(code),semester,programme).primaryCrn);
  // previously the first section won: C63 "only for MSc AI for Sciences" and C01 "only for PhD/MSc CS…"
  assert.ok(['C61','C62'].includes(pick('DSC5001','MSDS','SemA').section));
  assert.ok(['CA1','CA2'].includes(pick('CS5285','MSDS','SemA').section));
  assert.equal(pick('DSC6016','MSDS','SemA').crn,'15647');
  assert.ok(['12158'].includes(pick('DSC6016','MSDS','SemB').crn));
  // the lab follows the lecture's numeric suffix
  const is5411=m.makeDefaultSelection(course('IS5411'),'SemA','MSBISA');
  assert.equal(m.findSection(course('IS5411'),is5411.primaryCrn).section,'C61');
  assert.equal(m.findSection(course('IS5411'),is5411.tutorialCrn).section,'L61');
  assert.equal(m.selectionKeys(is5411).length,2);
  assert.deepEqual(Array.from(m.selectionKeys({primaryCrn:"1",tutorialCrn:null,extraCrns:["2",null]})),["1","2"]);
});

async function loadedPlanner(storage) {
  const h=harness({storage}),m=h.ctx.MSDS;
  m.createSearchSelect=(slot,config)=>{
    const control={options:[],config,setValue(){},setOptions(options){this.options=options;}};
    slot.control=control;return control;
  };
  vm.runInContext(fs.readFileSync(path.join(root,'assets/planner.js'),'utf8'),h.ctx);
  await tick();await tick();await tick();
  await m.loadCourseData();
  return h;
}

test('saved selections render on the timetable in their own semester', async () => {
  // DSC6016: Semester A meets Monday (CRN 15647), Semester B meets Wednesday (CRN 12158)
  const stored={MSDS:{SemA:{DSC6016:{primaryCrn:'15647',tutorialCrn:null},DSC5001:{primaryCrn:'15441',tutorialCrn:null}},SemB:{DSC6016:{primaryCrn:'12158',tutorialCrn:null}},Summer:{}}};
  const h=await loadedPlanner({'CITYU-current-programme':'MSDS','CITYU-planner-selections-v3':JSON.stringify(stored)});
  const semA=h.element('day-columns').innerHTML;
  assert.equal((semA.match(/course-event/g)||[]).length,2);
  assert.match(semA,/data-day-column="M"[^]*?DSC6016/);
  h.element('term-filter-row').handlers.click({target:{closest(){return {dataset:{termFilter:'SemB'}};}}});
  const semB=h.element('day-columns').innerHTML;
  assert.equal((semB.match(/course-event/g)||[]).length,1);
  assert.match(semB,/data-day-column="W"[^]*?DSC6016/);
  assert.equal(h.element('selected-tab-count').textContent,1);
});

test('clearing the timetable needs a second confirming click', async () => {
  const stored={MSDS:{SemA:{DSC5001:{primaryCrn:'15441',tutorialCrn:null}},SemB:{},Summer:{}}};
  const h=await loadedPlanner({'CITYU-current-programme':'MSDS','CITYU-planner-selections-v3':JSON.stringify(stored)});
  const clear=h.element('clear-selection');
  clear.handlers.click();
  assert.equal(h.element('selected-tab-count').textContent,1);      // first click only arms
  assert.equal(clear.textContent,'再点一次确认清空');
  clear.handlers.click();
  assert.equal(h.element('selected-tab-count').textContent,0);      // second click clears
  assert.equal(clear.textContent,'清空');
  assert.equal(Object.keys(JSON.parse(h.storage['CITYU-planner-selections-v3']).MSDS.SemA).length,0);
});

test('changing semester cancels a pending clear confirmation', async () => {
  const stored = { MSDS: {
    SemA: { DSC5001: { primaryCrn: '11599', tutorialCrn: null } },
    SemB: { DSC6016: { primaryCrn: '12158', tutorialCrn: null } },
    Summer: {}
  } };
  const key = 'CITYU-planner-selections-v3';
  const h = await loadedPlanner({ 'CITYU-current-programme': 'MSDS', [key]: JSON.stringify(stored) });
  const clear = h.element('clear-selection');
  clear.handlers.click();
  h.element('term-filter-row').handlers.click({ target: { closest: () => ({ dataset: { termFilter: 'SemB' } }) } });
  assert.equal(clear.textContent, '清空');
  clear.handlers.click();
  assert.equal(clear.textContent, '再点一次确认清空');
  assert.deepEqual(JSON.parse(h.storage[key]), stored);
  clear.handlers.click();
  const saved = JSON.parse(h.storage[key]);
  assert.deepEqual(saved.MSDS.SemB, {});
  assert.deepEqual(saved.MSDS.SemA, stored.MSDS.SemA);
});

test('prerequisite warnings accept any course of an "or" group', async () => {
  // CS6487: "CS5487 or CS5489 or CS5491" (MSCS / MSAI); warnings only show once something is selected
  let h=await loadedPlanner({'CITYU-current-programme':'MSCS'});
  const codes=(h)=>[...h.element('course-list').innerHTML.matchAll(/<span class="course-code">([^<]+)</g)].map((m)=>m[1]);
  const terms=(term)=>h.element('term-filter-row').handlers.click({target:{closest(){return {dataset:{termFilter:term}};}}});
  const warnings=()=>h.element('course-list').innerHTML.match(/先修课程未加入：[^<]*/g) || [];
  assert.ok(!h.element('course-list').innerHTML.includes('has-prereq-warning'));   // nothing selected yet
  const first=codes(h)[0];
  h=await loadedPlanner({'CITYU-current-programme':'MSCS','CITYU-planner-selections-v3':JSON.stringify({MSCS:{SemA:{[first]:{primaryCrn:'x',tutorialCrn:null}},SemB:{[first]:{primaryCrn:'x',tutorialCrn:null}},Summer:{}}})});
  if (!codes(h).includes('CS6487')) terms('SemB');
  assert.ok(codes(h).includes('CS6487'), 'CS6487 should be listed for MSCS');
  // other courses carry their own warnings; check the CS6487 one and make sure no warning lists alternatives as "、"
  assert.ok(warnings().includes('先修课程未加入：CS5487 或 CS5489 或 CS5491'), JSON.stringify(warnings()));
  assert.ok(!warnings().some((item)=>item.includes('、CS5489 或') || item.includes('CS5487、CS5489、')));
});
