// PR #9993: bounded replay of caption formatting only. No input files or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { explainDecompiledLine as explain, withLineNotes } from '../../js/decompiler/line-notes.js';
import { collectReport, reportHtml, reportMarkdown, reportFile } from '../../js/ui/investigation-report.js';

test('251: quoted opening/closing parentheses keep the entire return caption', () => {
  for (const literal of ['")"', '"("', "'('", "')'", '"a\\")"', "'\\''", '"a(白)"']) {
    const sentence = 'if (label == ' + literal + ') return caption;';
    assert.deepEqual(explain(sentence), {
      ja: 'label が ' + literal + ' と等しいとき、caption を返して関数を終える',
      en: 'when label equals ' + literal + ': return caption and leave',
    }, sentence);
  }
});

test('251: notes ignore comments but not comment-like text in a quoted name', () => {
  const expected = { ja:'caption を返して関数を終える', en:'return caption and leave' };
  for (const line of ['/* title */ return caption;', 'return caption; /* note */', 'return caption; /* unfinished',
    'return caption; // text', ' /* ( */ return caption; /* ) */ // done']) {
    assert.deepEqual(explain(line), expected, line);
  }
  for (const literal of ['"月//火"', '"Fri/*Sat*/"', '"a\\"//b"', "'/'"]) {
    assert.deepEqual(explain('return ' + literal + '; // caption'), {
      ja: literal + ' を返して関数を終える', en: 'return ' + literal + ' and leave',
    });
  }
});

test('251: a removed comment is a separator, never a way to fuse names', () => {
  assert.deepEqual(explain('return/**/caption;'), {ja:'caption を返して関数を終える', en:'return caption and leave'});
  assert.equal(explain('return label/* title */Name;')?.en, 'return label Name and leave');
});

test('251: localize new notes, keep existing notes and source lines untouched', () => {
  const lines = [{text:'return title; /* name */'}, {text:'return title;', note:'既存'}, {kind:'blank',text:''}];
  const original = structuredClone(lines);
  assert.deepEqual(withLineNotes(lines,'en').map(l=>l.note), ['return title and leave','既存',undefined]);
  assert.deepEqual(withLineNotes(lines,'ja').map(l=>l.note), ['title を返して関数を終える','既存',undefined]);
  assert.deepEqual(lines, original);
});

const now = new Date('2026-01-02T03:04:05Z');
function calendar(eol) {
  const labels=['likely','confirmed','ambiguous','draft','toString'];
  return {
    store:{get:key=>key==='fileInfo'?{name:'暦 (F)!'+eol+'Mon',format:'TXT'}:null},
    autoReport:{report:{goals:labels.map((verdict,i)=>({
      goal:{id:'c'+i,free:true,text:'Caption '+i},
      pinned:{verdict,top:{kind:'field',className:'Calendar',field:{name:'_title'},reasons:['year | month']}},
    }))}},
    notes:{nameEntries:()=>[{addr:1,name:'Math (A)!'}], comments:[['1','Line 1'+eol+'Line 2']]},
    bookmarks:{list:()=>[{addr:1,note:'Year | Month',tags:['日','月']}]},
  };
}
test('382: recorded finding captions retain order and both localized verdict sets', () => {
  const model = collectReport(calendar(' '), { now });
  assert.deepEqual(model.findings.map(f=>f.verdict), ['likely','confirmed','ambiguous']);
  for (const ja of [true,false]) {
    const md = reportMarkdown(model,{ja}), html = reportHtml(model,{ja});
    const labels = ja ? ['可能性が高い','確認済み','候補あり'] : ['Likely','Confirmed','Ambiguous'];
    labels.forEach((label,i) => {
      assert.ok(md.includes('| Caption '+i+' | Calendar.title | '+label+' | year \\| month |'));
      assert.ok(html.includes('>'+label+'</span>'));
    });
    assert.ok(html.includes('<html lang="'+(ja?'ja':'en')+'"'));
  }
});

test('382: titles, notes and dates fold CR, LF and CRLF once in both languages', () => {
  for (const eol of ['\r','\n','\r\n']) for (const ja of [true,false]) {
    const model = collectReport(calendar(eol), {now});
    model.findings = model.findings.slice(0,3);
    model.generatedAt = 'Friday (1)!'+eol+'Morning';
    const md = reportMarkdown(model,{ja});
    assert.ok(!md.includes('\r'));
    assert.ok(md.startsWith('# 暦 \\(F\\)\\! Mon — '+(ja?'調査レポート':'Investigation report')+'\n'));
    assert.ok(md.includes('- '+(ja?'作成':'Created')+': Friday \\(1\\)\\! Morning\n'));
    assert.ok(md.includes('| `0x1` | Math \\(A\\)\\! ★ | Line 1 Line 2 / Year \\| Month / \\#日 \\#月 |\n'));
  }
});

test('382: single-line before/after columns keep their table cell and caption', () => {
  for (const eol of ['\r','\n','\r\n']) {
    const model={file:{name:'Calendar'},generatedAt:'today',findings:[],functions:[],patches:[
      {addr:1,offset:0,before:'AA'+eol+'BB',after:'CC'+eol+'DD',label:'Label (1)!'+eol+'Year | Month'},
    ]};
    const md = reportMarkdown(model,{ja:false});
    assert.ok(md.includes('| `0x1` | `0x0` | `AA BB` | `CC DD` | Label \\(1\\)\\! Year \\| Month |\n'));
  }
});

test('382: downloaded file text follows the chosen language and extends an empty report', async () => {
  for (const ja of [true,false]) {
    const app=calendar('\r');
    app.autoReport.report.goals.length=3;
    const model=collectReport(app,{now});
    for (const [format,render] of [['md',reportMarkdown],['html',reportHtml]]) {
      const file = reportFile(app,format,{ja,now});
      assert.equal(await file.blob.text(),render(model,{ja}));
      assert.ok(file.name.endsWith('-report.'+format));
    }
    assert.ok(reportMarkdown(collectReport({}, {now}),{ja}).includes(ja?'記録はまだありません。':'Nothing recorded yet.'));
  }
});

