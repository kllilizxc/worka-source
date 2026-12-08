import {test,expect} from 'bun:test';
import fixture from './envelope-fixtures.json';
import {parseEnvelope} from './protocol';
for(const row of fixture.cases){
  test(`wire envelope: ${row.name}`,()=>{
    const parse=()=>parseEnvelope(row.json,fixture.scope,Date.parse(fixture.now));
    if(row.valid)expect(parse).not.toThrow();else expect(parse).toThrow();
  });
}
