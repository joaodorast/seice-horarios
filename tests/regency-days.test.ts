import{afterAll,beforeAll,describe,it,expect}from'vitest';import{startTestServer,type TestServer}from'./helpers.js';import{computePayrollWorkload}from'../shared/payroll.js';
let server:TestServer,ce:number,jp:number,serial=0;const call=(method:string,path:string,body?:unknown)=>server.call(method,path,body);
beforeAll(async()=>{server=await startTestServer();const units=(await call('GET','/units')).body;ce=units.find((u:any)=>u.code==='CE').id;jp=units.find((u:any)=>u.code==='JP').id;});afterAll(()=>server.close());
async function setup(unitId:number,grade='Fund I'){const t=(await call('POST','/teachers',{name:'Regente dias '+(++serial),unitId,unitIds:[ce,jp]})).body.id;const c=(await call('POST','/classes',{name:'Turma dias '+serial,grade,unitId,shift:'tarde'})).body;return{t,c};}
const getTeacher=(id:number)=>call('GET',`/teachers/${id}`).then(r=>r.body);
describe('gerenciador preserva dias da regência existente',()=>{
 for(const unit of ['CE','JP'])it(`preserva terça, quinta e sábado nos dois modos e na reativação em ${unit}`,async()=>{
  const unitId=unit==='CE'?ce:jp;const{t,c}=await setup(unitId);const otherUnit=unitId===ce?jp:ce;
  expect((await call('PUT',`/teachers/${t}/payroll`,{unitId,references:[{label:'Referência dos dias',kind:'regular',weeklyLessons:2}],regencies:[{classId:c.id,segment:'fund1',weeklyMinutes:975,weekdays:[2,4,6],enabled:true}]})).status).toBe(200);
  expect((await call('PUT',`/teachers/${t}/payroll`,{unitId:otherUnit,references:[{label:'Outra unidade',kind:'technical',weeklyLessons:3}],regencies:[]})).status).toBe(200);
  const otherProfile=(await getTeacher(t)).payrollProfiles.find((p:any)=>p.unitId===otherUnit);
  for(const enabled of[true,false,true]){
   expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c.id,teacherIds:[t],weeklyMinutes:975,enabled}]})).status).toBe(200);
   const saved=await getTeacher(t);const profile=saved.payrollProfiles.find((p:any)=>p.unitId===unitId);expect(profile.regencies[0]).toMatchObject({weekdays:[2,4,6],enabled,weeklyMinutes:975});expect(saved.payrollProfiles.find((p:any)=>p.unitId===otherUnit)).toEqual(otherProfile);
   if(enabled){const w=computePayrollWorkload([],[saved],[c],[],[],{enabledDays:[1,2,3,4,5,6]} as any,{scope:'semana',day:1,month:'2026-12'});expect(w.rows[0].payroll?.days).toEqual([2,4,6]);expect(w.rows[0].payroll?.attendanceDays).toBe(3);expect(w.grand.minutes).toBe(975);}
  }
 });
 it('mantém dias próprios de cada professora ao salvar várias na mesma turma e preserva o padrão de novas regências',async()=>{
  const{t,c}=await setup(ce,'Educação Infantil');const second=(await call('POST','/teachers',{name:'Segunda regente dias',unitId:ce,unitIds:[ce]})).body.id;
  await call('PUT',`/teachers/${t}/payroll`,{unitId:ce,references:[],regencies:[{classId:c.id,segment:'infantil',weeklyMinutes:1200,weekdays:[1,3],enabled:true}]});
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c.id,teacherIds:[t,second],weeklyMinutes:1200}]})).status).toBe(200);
  expect((await getTeacher(t)).payrollProfiles[0].regencies[0].weekdays).toEqual([1,3]);expect((await getTeacher(second)).payrollProfiles[0].regencies[0].weekdays).toEqual([1,2,3,4,5]);
  await call('PUT',`/teachers/${second}/payroll`,{unitId:ce,references:[],regencies:[{classId:c.id,segment:'infantil',weeklyMinutes:1200,weekdays:[2,4],enabled:true}]});
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c.id,teacherIds:[t,second],weeklyMinutes:1200}]})).status).toBe(200);
  expect((await getTeacher(t)).payrollProfiles[0].regencies[0].weekdays).toEqual([1,3]);expect((await getTeacher(second)).payrollProfiles[0].regencies[0].weekdays).toEqual([2,4]);
 });
 it('a rota individual reutiliza os dias previamente cadastrados',async()=>{
  const{t,c}=await setup(ce);await call('PUT',`/teachers/${t}/payroll`,{unitId:ce,references:[],regencies:[{classId:c.id,segment:'fund1',weeklyMinutes:1350,weekdays:[1,5],enabled:false}]});
  expect((await call('PUT',`/classes/${c.id}/regent`,{teacherId:t})).status).toBe(200);expect((await getTeacher(t)).payrollProfiles[0].regencies[0]).toMatchObject({weekdays:[1,5],enabled:true});
 });
});
