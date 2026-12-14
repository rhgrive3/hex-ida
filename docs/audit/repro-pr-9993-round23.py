# Manual, exact-blob audit replay; isolated Chromium, not full application CI.
# Run from repository root with Python Playwright and Chromium installed.
# CHROMIUM_EXECUTABLE may override the browser executable.
import hashlib
import os
import re
from pathlib import Path
from playwright.sync_api import sync_playwright

EXPECTED_BLOB = "e4a27dd41bfb679b019df5e53f3e701998eaf102"

NESTED = r"""async ({mode}) => {
 const {ProductRouter,matchRoute}=globalThis.auditRouter;
 const assert=(ok,msg)=>{if(!ok)throw Error(msg);count++};let count=0;
 const routes=[{pattern:'/investigate'},{pattern:'/page/:id?'}];
 const initialLength=history.length;
 let redirected=false,router,innerResult,errors=0,captures=0,restores=0,rendered=[],disposals=[];
 const views=[];
 const view=(path)=>{const el=document.createElement('div');el.textContent=path;document.body.append(el);const v={path,el,getState(){captures++;return {path}},restoreState(s){restores++;assert(s.path===path,'restored wrong state')},dispose(){disposals.push(path);el.remove()}};views.push(v);return v;};
 router=new ProductRouter(routes,{onRoute(current){const path=current.fullPath;rendered.push(path);if(path==='/page/inner'&&['innerFail','onStateFail'].includes(mode))throw Error('fixture failure');if(path==='/page/outer'&&['push','replace','innerFail','triple','sequential','sequenceReplace'].includes(mode)){innerResult=router.navigate('/page/inner',{replace:mode==='replace'});}if(path==='/page/outer'&&['sequential','sequenceReplace'].includes(mode))innerResult=router.navigate('/page/final',{replace:mode==='sequenceReplace'});if(path==='/page/inner'&&mode==='triple')innerResult=router.navigate('/page/final');return view(path)},onState({current}){if(!redirected&&current.fullPath==='/page/outer'&&['onState','onStateFail'].includes(mode)){redirected=true;innerResult=router.navigate('/page/inner')}},onError(){errors++}});
 router.start();assert(router.depth===0,'initial depth');assert(history.state.depth===0,'initial history depth');
 const outer=router.navigate('/page/outer');
 const failed=mode==='innerFail',replace=['replace','sequenceReplace'].includes(mode),target=failed?'/investigate':mode==='onStateFail'?'/page/outer':['triple','sequential','sequenceReplace'].includes(mode)?'/page/final':'/page/inner',expectedDepth=failed||replace?0:1;
 assert(outer===!failed,'outer return');assert(innerResult===!(failed||mode==='onStateFail'),'inner return');assert(router.depth===expectedDepth,'depth '+router.depth);assert(history.state.depth===expectedDepth,'history depth');assert(location.hash==='#'+target,'hash '+location.hash);assert(router.current.fullPath===target,'current');assert(history.length===initialLength+(expectedDepth?1:0),'history length');assert(router.maxDepth===expectedDepth,'maxDepth '+router.maxDepth);assert(router.canForward()===false,'phantom forward');assert(captures===1,'captures '+captures);assert(router._navDepth===0&&router._uncommittedBaseDepth===null&&router._uncommittedBaseMaxDepth===null&&router._uncommittedBaseStack===null&&router._pendingNavigationCommit===null,'frame cleanup');assert(errors===((failed||mode==='onStateFail')?1:0),'error count');
 if(expectedDepth){let before=rendered.length;let pop=new Promise(resolve=>addEventListener('popstate',resolve,{once:true}));assert(router.back(),'back');await pop;await new Promise(r=>setTimeout(r,50));assert(router.current.fullPath==='/investigate','back route');assert(router.depth===0&&history.state.depth===0,'back depth');assert(rendered.length===before+1,'back duplicate render');assert(restores===1,'back restore');before=rendered.length;pop=new Promise(resolve=>addEventListener('popstate',resolve,{once:true}));assert(router.forward(),'forward');await pop;await new Promise(r=>setTimeout(r,50));assert(router.current.fullPath===target,'forward route');assert(router.depth===1&&history.state.depth===1,'forward depth');assert(rendered.length===before+1,'forward duplicate render');}
 assert(document.body.children.length===1,'one active view');router.stop();assert(router.navigate('/page/stopped')===false,'stop');return {mode,count,rendered,disposals};
}
"""

GUARD = r"""async () => {
 const {ProductRouter}=globalThis.auditRouter;
 let count=0, captures=0, restores=0;
 const assert=(ok,msg)=>{if(!ok)throw Error(msg);count++};
 const router=new ProductRouter([{pattern:'/investigate'},{pattern:'/page/:id'}],{onRoute(current){return {getState(){captures++;return {path:current.fullPath}},restoreState(s){restores++;assert(s.path===current.fullPath,'restore target')}}}});
 router.start();
 history.replaceState({hexUi:true,key:100,depth:7,viewState:{path:'/page/owned'}},'','#/page/owned');
 router.capture();assert(captures===0,'mismatched depth capture');assert(history.state.depth===7,'mismatched history retained');
 router.onHash();assert(router.depth===7,'owned hash depth');assert(router.maxDepth===7,'owned hash maxDepth');assert(router.current.fullPath==='/page/owned','owned hash path');assert(router._pendingRestore,'restore scheduled');
 router.capture();assert(captures===0,'pending restore capture');assert(history.state.viewState.path==='/page/owned','saved state retained');
 await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
 assert(restores===1,'restore once');assert(!router._pendingRestore,'restore flag cleared');
 router.capture();assert(captures===1,'capture after restore');router.stop();
 return {mode:'ownedHashAndRestore',count};
}
"""

POP = r"""async () => {
 const {ProductRouter}=globalThis.auditRouter;let count=0,errors=0,fail=false,rendered=[];
 const assert=(ok,msg)=>{if(!ok)throw Error(msg);count++};
 const router=new ProductRouter([{pattern:'/investigate'},{pattern:'/page/:id'}],{onRoute(current){const path=current.fullPath;rendered.push(path);if(fail&&path==='/page/bad')throw Error('fixture');const el=document.createElement('div');el.textContent=path;document.body.append(el);return {getState(){return {path}},dispose(){el.remove()}}},onError(){errors++}});
 const until=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20))}throw Error('history recovery timed out')};
 router.start();router.navigate('/page/bad');router.navigate('/page/good');const length=history.length;
 fail=true;assert(router.back(),'back initiated');await until(()=>errors===1&&!router._popRecovery&&location.hash==='#/page/good');await new Promise(r=>setTimeout(r,50));
 assert(router.current.fullPath==='/page/good','rollback route');assert(location.hash==='#/page/good','rollback URL');assert(history.state.depth===2,'rollback history state');assert(router.depth===2&&router.maxDepth===2,'rollback depth');assert(history.length===length,'native history length preserved');assert(document.body.children.length===1&&document.body.textContent==='/page/good','rollback view');assert(rendered.filter(p=>p==='/page/bad').length===2,'failed pop not repeated');
 fail=false;assert(router.back(),'retry back');await until(()=>router.current.fullPath==='/page/bad');await new Promise(r=>setTimeout(r,50));assert(router.depth===1&&history.state.depth===1,'retry depth');assert(location.hash==='#/page/bad','retry URL');assert(router.forward(),'forward');await until(()=>router.current.fullPath==='/page/good');assert(history.length===length,'history still preserved');router.stop();return {mode:'failedPopRollback',count};
}
"""


def main():
    root = Path(__file__).resolve().parents[2]
    raw = (root / "js/ui/router.js").read_bytes()
    blob = hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()
    if blob != EXPECTED_BLOB:
        raise RuntimeError(f"router blob mismatch: {blob}; check out the recorded source commit")
    source = re.sub(r"^import .*;\s*$", "", raw.decode(), flags=re.M).replace("export ", "")
    source = "function recordFallback(){};\n" + source + "\nglobalThis.auditRouter={ProductRouter,matchRoute};"
    results = []
    with sync_playwright() as playwright:
        options = {"headless": True}
        if os.environ.get("CHROMIUM_EXECUTABLE"):
            options["executable_path"] = os.environ["CHROMIUM_EXECUTABLE"]
        browser = playwright.chromium.launch(**options)
        print("Chromium", browser.version, "source", blob)
        def run(script, arg=None):
            page = browser.new_page()
            try:
                page.set_content("<body></body>")
                page.evaluate("history.replaceState(null,'','#/investigate')")
                page.add_script_tag(content=source)
                result = page.evaluate(script, arg)
                results.append(result)
                print(result)
            finally:
                page.close()
        try:
            for mode in ("push", "replace", "innerFail", "triple", "onState", "onStateFail", "sequential", "sequenceReplace"):
                run(NESTED, {"mode": mode})
            run(GUARD)
            run(POP)
        finally:
            browser.close()
    total = sum(result["count"] for result in results)
    if len(results) != 10 or total != 208:
        raise RuntimeError(f"unexpected count: {len(results)} scenarios, {total} assertions")
    print(f"{len(results)} scenarios, {total} assertions passed")


if __name__ == "__main__":
    main()
