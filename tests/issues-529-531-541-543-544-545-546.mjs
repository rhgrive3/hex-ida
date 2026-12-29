import assert from 'node:assert/strict';
import fs from 'node:fs';
const app=fs.readFileSync('js/app.js','utf8');
assert.match(app,/buildObjcRuntimeIndex/); assert.match(app,/buildObjcRuntimeModel/); assert.match(app,/buildSwiftMetadataModel/); assert.match(app,/buildSwiftRuntimeIndex/);
assert.match(app,/protocolList/); assert.match(app,/categoryList/); assert.match(app,/this\.objcRuntime/); assert.match(app,/this\.swiftRuntime/);
assert.match(app,/const capability = slice\?\.capability/); assert.match(app,/instructionAlignment/); assert.match(app,/analysisLevel/);
assert.match(app,/validatedFunctionRange/); assert.match(app,/function-start-not-executable/); assert.match(app,/symbol-range-crosses-executable-region/);
assert.match(app,/ensureRecognition/); assert.match(app,/rankApplicationFunctions/); assert.match(app,/new KnowledgeDB/);
const ai=fs.readFileSync('js/ai/ui/hex-context-legacy.js','utf8');
assert.match(ai,/instructionBytes\(app\)/); assert.match(ai,/scannedCount/); assert.match(ai,/truncationReason/); assert.match(ai,/coverage/);
assert.doesNotMatch(ai,/\(start - region\.vmAddr\) \/ 4n/);
assert.doesNotMatch(ai,/sym\.names\.length && out\.length < limit/);
const product=fs.readFileSync('js/ui/product-base.js','utf8');
assert.match(product,/EXPLORER_SOURCE_LIMIT|queryFunctions/); assert.match(product,/annotateCollection|queryStrings/); assert.match(product,/complete\s*===?\s*false|complete===false/); assert.match(product,/classification:item\.classification|genericEvidenceStatus/); const explorer=fs.readFileSync('js/ui/explorer-index.js','utf8'); assert.match(explorer,/truncationReason/);
assert.match(product,/validatedFunctionRange/);
const classification = fs.readFileSync('js/analysis/query/product-surface.js','utf8');
assert.match(classification,/base\?\.knowledge\?\.classification[^]*?classifyFunction\(input,[^]*?\{ signature \}/);
assert.equal(/maxFunctions:350000/.test(classification),true);
// #541: the product query must load recognition on demand and keep the
// knowledge provenance even when the semantic refinement is unavailable.
const {createAnalysisSnapshot} = await import('../js/analysis/query/snapshot.js');
const {createProductSurfaceQueries} = await import('../js/analysis/query/product-surface.js');
const snapshot = createAnalysisSnapshot({binaryId:'fixture-541'});
let requests = 0;
const host = {
  analysisQueries:{snapshot:async()=>snapshot},
  async ensureRecognition(options) {
    requests++;
    assert.equal(options.maxFunctions,350000);
    this.recognition = {records:[{address:0x1000n,classification:'APPLICATION',knowledgeSourceId:'known'}]};
  },
  async analyzeFunctionAt(){return null;},
};
const queries = createProductSurfaceQueries(host);
const result = await queries.classification(snapshot,0x1000n);
assert.equal(result.value.classification,'APPLICATION');
assert.equal(result.value.base.knowledgeSourceId,'known');
assert.equal(result.completeness,'partial');
await queries.classification(snapshot,0x1000n);
assert.equal(requests,1);
console.log('App/Product remaining issue guards passed');
