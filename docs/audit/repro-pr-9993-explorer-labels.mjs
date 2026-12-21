// PR #9993, frozen unresolved ordinals 373–375: UI labels only, no project file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryFunctions, queryFunctionsFast, queryStrings, stringQueryIndexStats } from '../../js/ui/explorer-index.js';

function catalog(source) {
  const filters = [];
  const app = { analysisQueries: {
    snapshot: async () => ({}),
    functions: async (_, filter, {offset, limit}) => {
      filters.push(filter);
      const rows = source.filter(row => {
        if (filter.address != null) return row?.address === filter.address;
        if (!filter.text) return true;
        const name = String(row?.name ?? '').toLowerCase();
        return filter.exactName ? name === filter.text : name.includes(filter.text);
      });
      const value = rows.slice(offset, offset + limit);
      const end = offset + value.length;
      return {value, completeness:'complete', page:{offset,limit,returned:value.length,
        total:rows.length, next:end < rows.length ? end : null}};
    },
  }};
  return {app, filters};
}

test('373: mixed numeric row IDs and gaps keep the corresponding labels and lengths', async () => {
  const symbols = {funcs:['1',null,'',false,2**53, ' 0x0B ', 'bad', 17],
    addrs:['1',' ','bad',11n,17],names:['April','X','Y','May','June'],
    funcEnds:[3,4,5,6,7,'15','',22n]};
  const page = await queryFunctionsFast({symbols},'');
  assert.deepEqual(page.items.map(r=>[r.addr,r.name,r.size]),
    [[1n,'April',2n],[11n,'May',4n],[17n,'June',5n]]);
  assert.equal(page.total,3);
  assert.deepEqual((await queryFunctionsFast({symbols:{funcs:[]}},'')).items,[]);
});

test('373: non-indexed view falls back, typed lists keep labels and do not requery', async () => {
  const {app,filters}=catalog([{address:4n,name:'June'}]);
  app.symbols={funcs:new DataView(new ArrayBuffer(4))};
  assert.equal((await queryFunctionsFast(app,'')).items[0]?.name,'June');
  assert.equal(filters.length,1);
  app.symbols={funcs:new Uint16Array([1,2]),addrs:new Uint16Array([1,2]),
    names:['April','May'],funcEnds:new Uint16Array([3,6])};
  assert.deepEqual((await queryFunctionsFast(app,'')).items.map(e=>[e.name,e.size]),[['April',2n],['May',4n]]);
  assert.equal(filters.length,1);
});

test('373: zero quota, partial pages and empty sources have honest continuations', async () => {
  const rows = [{text:'April'}, {text:'May'}, {text:'June'}];
  assert.equal(await queryStrings(rows,'  '),rows);
  for (const q of ['ma','']) {
    const page=await queryStrings(rows,q,{offset:0,limit:0});
    assert.equal(page.length,0);
    assert.deepEqual(page.queryPage,{offset:0,limit:0,returned:0,total:q?null:3,next:null});
    assert.deepEqual((await queryStrings([],q,{limit:2})).queryPage,
      {offset:0,limit:2,returned:0,total:0,next:null});
    rows.complete=false;
    const tail=await queryStrings(rows,q,{offset:6,limit:1});
    assert.deepEqual(tail.queryPage,{offset:6,limit:1,returned:0,total:null,next:null});
    assert.equal(tail.complete,false);
    delete rows.complete;
  }
});

test('374: a plain subCafe label is text; an explicit sub_12 label denotes an ID', async () => {
  const {app,filters}=catalog([{address:3n,name:'subCafe'},{address:0x12n,name:'Berry'}]);
  assert.equal((await queryFunctions(app,' subCafe '))[0]?.name,'subCafe');
  assert.deepEqual(filters.at(-1),{text:'subcafe'});
  assert.equal((await queryFunctions(app,'sub_12'))[0]?.name,'Berry');
  assert.deepEqual(filters.at(-1),{address:18n});
});

test('374: incomplete list rows are skipped without dropping later labels', async () => {
  const {app}=catalog([null,{address:false,name:'x'},{address:'',name:'y'},{address:'?',name:'z'},
    {start:10,name:'May'},{startAddress:3n,name:'April'},{id:'12',name:'June'}]);
  const rows=await queryFunctions(app,'');
  assert.deepEqual(rows.map(r=>[r.addr,r.name]), [[3n,'April'],[10n,'May'],[12n,'June']]);
});

test('374: numeric and decimal lengths remain aligned; absent ends stay unknown', async () => {
  const symbols={funcs:[1n,4n,8n,10n],addrs:[1n,4n,8n,10n],names:['A','B','C','D']};
  const endings=[4,'6',6,'n/a'];
  for (const ext of [{funcEnds:endings},{_functionEnd:i=>endings[i]}]) {
    const rows=await queryFunctionsFast({symbols:{...symbols,...ext}},'');
    assert.deepEqual(rows.items.map(r=>r.size),[3n,2n,null,null]);
  }
});

test('374: partial string pages preserve metadata and explicit pagination', async () => {
  const rows = [{text:'Day 1'},{text:'Night 2'},{text:'Day 3'},{text:'Day 4'}];
  const meta={complete:false,truncated:true,truncationReason:'limited',scannedBytes:36,unscannedRegions:[3]};
  Object.assign(rows,meta);
  for (const q of ['', ' day ']) {
    const page=await queryStrings(rows,q,{offset:1.9,limit:1.4});
    assert.deepEqual(page.map(r=>r.text),[q?'Day 3':'Night 2']);
    assert.deepEqual(page.queryPage,{offset:1,limit:1,returned:1,total:null,next:2});
    for (const [k,v] of Object.entries(meta)) {
      assert.deepEqual(page[k],v);
      assert.equal(Object.keys(page).includes(k),false);
    }
    const end=await queryStrings(rows,q,{offset:page.queryPage.next,limit:3});
    assert.deepEqual(end.map(r=>r.text),q?['Day 4']:['Day 3','Day 4']);
    assert.equal(end.queryPage.next,null);
    assert.equal((await queryStrings(rows,q,{offset:-1,limit:-2})).length,0);
  }
});

test('375: order by row ID survives alternative sorts, page boundaries and duplicate labels', async () => {
  const symbols={funcs:[30,10,40,20],addrs:[10,'20',30,40n],
    names:['Zulu','Aster','Aster','June'],funcEnds:[33n,11n,42n,27n]};
  const list=async options=>(await queryFunctionsFast({symbols},'',options)).items.map(r=>r.addr);
  assert.deepEqual(await list({}),[10n,20n,30n,40n]);
  assert.deepEqual(await list({sort:'name'}),[20n,30n,40n,10n]);
  assert.deepEqual(await list({sort:'size'}),[20n,30n,40n,10n]);
  assert.deepEqual(await list({offset:1,limit:2}),[20n,30n]);
  const hit=await queryFunctionsFast({symbols},'asTeR',{excludeSet:new Set([20n])});
  assert.deepEqual(hit.items.map(i=>i.addr),[30n]);
  assert.equal(hit.excludedCount,1);
  assert.deepEqual(symbols.funcs,[30,10,40,20]);
});

test('375: changed and replaced captions refresh cached matches and storage estimate', async () => {
  const rows=[{text:'May'},{text:'June'}];
  assert.equal((await queryStrings(rows,'May')).length,1);
  const before=stringQueryIndexStats(rows);
  rows[0].text='April';
  assert.equal((await queryStrings(rows,'May')).length,0);
  assert.equal((await queryStrings(rows,'April'))[0],rows[0]);
  const after=stringQueryIndexStats(rows);
  assert.equal(after.estimatedHeapBytes-before.estimatedHeapBytes,4);
  rows[0]={text:'April'};
  assert.equal((await queryStrings(rows,'April'))[0],rows[0]);
  assert.deepEqual(stringQueryIndexStats(rows),after);
  rows[0]={text:'May'};
  assert.equal((await queryStrings(rows,'April')).length,0);
  assert.deepEqual(stringQueryIndexStats(rows),before);
});

test('375: exact label, synthesized ID and substring have the same priority in both listing paths', async () => {
  for (const explicit of [true,false]) for (const numeric of [true,false]) {
    const source=[{address:1n,name:'sub_abcde'}, {address:2n,name:'apricot'},
      ...(numeric?[{address:0xabcdn,name:'Tea'}]:[]),
      ...(explicit?[{address:0xabcen,name:'sub_abcd'}]:[])];
    const {app}=catalog(source);
    const ids=source.map(r=>r.address);
    app.symbols={funcs:ids,addrs:ids,names:source.map(r=>r.name)};
    const expected=explicit?'sub_abcd':numeric?'Tea':'sub_abcde';
    for (const offset of [0,1]) {
      const opts={offset,limit:1};
      const actual=await queryFunctionsFast(app,'sub_ABCD',opts);
      const ordinary=await queryFunctions(app,'sub_ABCD',opts);
      assert.deepEqual(ordinary.map(r=>r.name),offset?[]:[expected]);
      assert.deepEqual(actual.items.map(r=>r.name),offset?[]:[expected]);
      assert.equal(actual.total,1);
    }
  }
});

function* permutations(ids) {
  if (ids.length===0) {yield []; return;}
  for (const id of ids) for (const tail of permutations(ids.filter(x=>x!==id))) yield [id,...tail];
}
test('375: independent order of names and items cannot hide a matching label', async () => {
  const labels=new Map([[3,'May'],[5,'June'],[9,'July'],[12,'March']]);
  const sorted=[...labels.keys()];
  let cases=0;
  for (const funcs of permutations(sorted)) for (const addrs of permutations(sorted)) {
    const symbols={funcs,addrs,names:addrs.map(id=>labels.get(id)),funcEnds:funcs.map(id=>id+1)};
    const page = await queryFunctionsFast({symbols},'');
    assert.deepEqual(page.items.map(r=>[Number(r.addr),r.name,r.size]),sorted.map(id=>[id,labels.get(id),1n]),
      'rows '+funcs+' labels '+addrs);
    cases++;
  }
  assert.equal(cases,576);
});
