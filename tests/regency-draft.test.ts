import{describe,it,expect}from'vitest';
import{partitionRegencyDraft}from'../src/features/regencyDraft';
describe('salvar lote de regências com escolhas incompletas',()=>{
 it('libera as 11 prontas e mantém a turma fixa sem professora pendente entre 12 escolhas',()=>{
  const draft=Object.fromEntries(Array.from({length:12},(_,i)=>[i+1,i===4?[]:[100+i]]));
  const modes=Object.fromEntries(Array.from({length:12},(_,i)=>[i+1,true]));
  const {ready,pendingIds}=partitionRegencyDraft(draft,modes,true);
  expect(ready).toHaveLength(11);expect(pendingIds).toEqual([5]);expect(ready.some(([id])=>id==='5')).toBe(false);
  expect(draft[5]).toEqual([]);
  expect(partitionRegencyDraft({5:[105]},modes,true)).toEqual({pendingIds:[],ready:[['5',[105]]]});
 });
 it('remoção explícita pela grade pode salvar, mas carga fixa sem professora continua pendente',()=>{
  expect(partitionRegencyDraft({1:[],2:[]},{1:false,2:true},true)).toEqual({pendingIds:[2],ready:[['1',[]]]});
 });
 it('carga inválida não impede salvar a contagem pela grade e nunca é enviada como carga fixa',()=>{
  expect(partitionRegencyDraft({1:[10],2:[20]},{1:true,2:false},false)).toEqual({pendingIds:[1],ready:[['2',[20]]]});
 });
});
