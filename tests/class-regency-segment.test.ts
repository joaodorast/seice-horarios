import{afterAll,beforeAll,describe,it,expect}from'vitest';
import{startTestServer,type TestServer}from'./helpers.js';
import{computePayrollWorkload}from'../shared/payroll.js';
let server:TestServer,ce:number,jp:number,serial=0;
const call=(method:string,path:string,body?:unknown)=>server.call(method,path,body);
beforeAll(async()=>{server=await startTestServer();const units=(await call('GET','/units')).body;ce=units.find((u:any)=>u.code==='CE').id;jp=units.find((u:any)=>u.code==='JP').id;});
afterAll(()=>server.close());
async function setup(unit:number){const t=(await call('POST','/teachers',{name:'Segmento regente '+(++serial),unitId:unit,unitIds:[ce,jp]})).body.id;const c=(await call('POST','/classes',{name:'Turma segmento '+serial,grade:'Fund I',unitId:unit,shift:'tarde'})).body;const sibling=(await call('POST','/classes',{name:'Outra turma segmento '+serial,grade:'Fund I',unitId:unit,shift:'manha'})).body;return{t,c,sibling};}
const teacher=(id:number)=>call('GET',`/teachers/${id}`).then(r=>r.body);
describe('sincroniza apenas o segmento das regências ao editar a turma',()=>{
 for(const unit of ['CE','JP'])it(`atualiza em ${unit} nos dois sentidos, preservando carga, dias, modo e outros vínculos`,async()=>{
  const unitId=unit==='CE'?ce:jp;const{t,c,sibling}=await setup(unitId);
  const profile={unitId,references:[{label:'Referência preservada',kind:'regular',weeklyLessons:3}],defaultWeeklyMinutes:1080,defaultRegencySegment:'fund1',regencies:[{classId:c.id,segment:'fund1',weeklyMinutes:1017,weekdays:[2,4,6],enabled:false},{classId:sibling.id,segment:'fund1',weeklyMinutes:1350,weekdays:[1,2,3,4,5],enabled:true}]};
  expect((await call('PUT',`/teachers/${t}/payroll`,profile)).status).toBe(200);
  const otherUnit=unitId===ce?jp:ce;expect((await call('PUT',`/teachers/${t}/payroll`,{unitId:otherUnit,references:[{label:'Outra unidade',kind:'technical',weeklyLessons:2}],regencies:[]})).status).toBe(200);
  const before=(await teacher(t)).payrollProfiles;
  for(const [grade,segment]of[['Educação Infantil','infantil'],['Fund I','fund1']]){
   expect((await call('PUT',`/classes/${c.id}`,{...c,grade})).status).toBe(200);
   const after=(await teacher(t)).payrollProfiles;
   expect(after).toEqual(before.map((p:any)=>({...p,regencies:p.regencies.map((g:any)=>g.classId===c.id?{...g,segment}:g)})));
  }
 });
 it('atualiza todas as regentes e conserva o total implícito das regências antigas',async()=>{
  const{t,c}=await setup(ce);const second=(await call('POST','/teachers',{name:'Co regente segmento '+(++serial),unitId:ce,unitIds:[ce]})).body.id;
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c.id,teacherIds:[t,second]}]})).status).toBe(200);
  for(const id of[t,second])expect((await call('PUT',`/teachers/${id}/payroll`,{unitId:ce,references:[],regencies:[{classId:c.id,segment:'fund1',weekdays:[2,4],enabled:true}]})).status).toBe(200);
  expect((await call('PUT',`/classes/${c.id}`,{...c,grade:'Educação Infantil'})).status).toBe(200);
  for(const id of[t,second]){const saved=await teacher(id);expect(saved.payrollProfiles[0].regencies[0]).toEqual({classId:c.id,segment:'infantil',weekdays:[2,4],enabled:true,weeklyMinutes:540});const w=computePayrollWorkload([],[saved],[{...c,grade:'Educação Infantil'}],[],[],{enabledDays:[1,2,3,4,5]} as any,{scope:'semana',day:1,month:'2026-12'});expect(w.grand.minutes).toBe(540);}
 });
 it('sincroniza pela importação; simulação não modifica turma nem regência',async()=>{
  const{t,c}=await setup(ce);await call('PUT',`/teachers/${t}/payroll`,{unitId:ce,references:[],regencies:[{classId:c.id,segment:'fund1',weeklyMinutes:975,weekdays:[1,3,5]}]});
  const input={rows:[{line:2,values:{name:c.name,grade:'Educação Infantil'}}],options:{existing:'update'},dryRun:true};
  expect((await call('POST','/import/classes',input)).status).toBe(200);expect((await teacher(t)).payrollProfiles[0].regencies[0].segment).toBe('fund1');
  const actual=await call('POST','/import/classes',{...input,dryRun:false});expect(actual.status).toBe(200);expect(actual.body.summary.update).toBe(1);expect((await teacher(t)).payrollProfiles[0].regencies[0]).toMatchObject({segment:'infantil',weeklyMinutes:975,weekdays:[1,3,5]});
 });
 it('desfaz a edição da turma se a atualização financeira falhar',async()=>{
  const{t,c}=await setup(ce);await call('PUT',`/teachers/${t}/payroll`,{unitId:ce,references:[],regencies:[{classId:c.id,segment:'fund1',weeklyMinutes:1350,weekdays:[1,2,3,4,5]}]});
  await server.db.exec(`CREATE FUNCTION reject_segment_sync() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id=${t} THEN RAISE EXCEPTION 'SEGMENT_SYNC_TEST'; END IF; RETURN NEW; END; $$; CREATE TRIGGER reject_segment_sync BEFORE UPDATE OF payroll_profiles ON teachers FOR EACH ROW EXECUTE FUNCTION reject_segment_sync();`);
  try{expect((await call('PUT',`/classes/${c.id}`,{...c,grade:'Educação Infantil'})).status).toBe(500);expect((await call('GET',`/classes/${c.id}`)).body.grade).toBe('Fund I');expect((await teacher(t)).payrollProfiles[0].regencies[0].segment).toBe('fund1');}finally{await server.db.exec('DROP TRIGGER reject_segment_sync ON teachers;DROP FUNCTION reject_segment_sync();');}
 });
});
