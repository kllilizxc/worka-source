import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {cacheNativeBuiltins} from '../scripts/cache-native-builtins.mjs';
test('keeps internal module identity, retries errors and missing modules',()=>{
 let calls=0;const one={};
 const api={requireBuiltin(id){calls++;if(id==='bad')throw Error('missing');return id==='one'?one:undefined;}};
 const code='function requireBuiltin(moduleId) {\n    return api.requireBuiltin(moduleId);\n}\nglobalThis.read=requireBuiltin;';
 const scope={api};vm.runInNewContext(cacheNativeBuiltins(code),scope);
 assert.equal(scope.read('one'),one);assert.equal(scope.read('one'),one);assert.equal(calls,1);
 assert.throws(()=>scope.read('bad'),/missing/);assert.throws(()=>scope.read('bad'),/missing/);assert.equal(calls,3);
 assert.equal(scope.read('absent'),undefined);assert.equal(scope.read('absent'),undefined);assert.equal(calls,5);
 assert.equal(cacheNativeBuiltins(cacheNativeBuiltins(code)),cacheNativeBuiltins(code));
});
