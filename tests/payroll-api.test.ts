import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {startTestServer,type TestServer} from './helpers.js';
import {upsertUser} from '../server/auth.js';
let server:TestServer,ce:number,jp:number,teacher:number,other:number,ceClass:number,jpClass:number,subject:number;
const call=(method:string,path:string,body?:unknown)=>server.call(method,path,body);
beforeAll(async()=>{
 server=await startTestServer();const units=(await call('GET','/units')).body;ce=units.find((u:any)=>u.code==='CE').id;jp=units.find((u:any)=>u.code==='JP').id;
 teacher=(await call('POST','/teachers',{name:'Professor Compartilhado',unitId:ce,unitIds:[ce,jp]})).body.id;
 other=(await call('POST','/teachers',{name:'Outro Professor',unitId:ce,unitIds:[ce]})).body.id;
 ceClass=(await call('POST','/classes',{name:'CE Fund I',grade:'Fund I',shift:'manha',unitId:ce})).body.id;
 jpClass=(await call('POST','/classes',{name:'JP Fund I',grade:'Fund I',shift:'manha',unitId:jp})).body.id;
 subject=(await call('POST','/subjects',{name:'Disciplina de teste',workloadKind:'technical'})).body.id;
});
afterAll(()=>server.close());
describe('API de carga por regência e classificação',()=>{
 it('persiste classificação da disciplina na criação e edição',async()=>{
   expect((await call('GET','/subjects')).body.find((s:any)=>s.id===subject).workloadKind).toBe('technical');
   await call('PUT',`/subjects/${subject}`,{name:'Disciplina de teste',workloadKind:'regular'});
   expect((await call('GET','/subjects')).body.find((s:any)=>s.id===subject).workloadKind).toBe('regular');
 });
 it('aceita aula sem professor e mantém conflito da turma',async()=>{
   const input={teacherId:null,classId:ceClass,subjectId:subject,weekday:1,start:'07:00',end:'07:50'};
   const created=await call('POST','/lessons',input);expect(created.status).toBe(201);expect(created.body.lesson.teacherId).toBeNull();
   expect((await call('POST','/lessons',{...input,classId:jpClass})).status).toBe(201);
   expect((await call('POST','/lessons',input)).status).toBe(409);
   expect((await call('POST','/lessons',{...input,teacherId:0,weekday:3})).status).toBe(422);
 });
 it('persiste classificação por aula e não aceita enum inválido',async()=>{
   const input={teacherId:teacher,classId:ceClass,subjectId:subject,weekday:2,start:'07:00',end:'07:50',workloadKind:'technical'};
   const created=await call('POST','/lessons',input);expect(created.status).toBe(201);expect(created.body.lesson.workloadKind).toBe('technical');
   const {workloadKind,...legacy}=input;void workloadKind;const preserved=await call('PUT',`/lessons/${created.body.lesson.id}`,legacy);expect(preserved.body.lesson.workloadKind).toBe('technical');
   const edited=await call('PUT',`/lessons/${created.body.lesson.id}`,{...input,workloadKind:'regular'});expect(edited.body.lesson.workloadKind).toBe('regular');
   expect((await call('POST','/lessons',{...input,weekday:3,workloadKind:'invalid'})).status).toBe(422);
 });
 it('salva regência e referências sem duplicar a turma e sem misturar unidades',async()=>{
   const input={unitId:ce,references:[{label:'Geografia',kind:'regular',weeklyLessons:6}],regencies:[{classId:ceClass,segment:'fund1',weekdays:[1,2,3,4,5]}]};
   expect((await call('PUT',`/teachers/${teacher}/payroll`,input)).status).toBe(200);
   expect((await call('PUT',`/teachers/${other}/payroll`,input)).status).toBe(409);
   expect((await call('PUT',`/teachers/${teacher}/payroll`,{...input,regencies:[...input.regencies,...input.regencies]})).status).toBe(422);
   expect((await call('PUT',`/teachers/${teacher}/payroll`,{...input,regencies:[{...input.regencies[0],classId:jpClass}]})).status).toBe(422);
   expect((await call('PUT',`/teachers/${teacher}/payroll`,{unitId:jp,references:[],regencies:[{classId:jpClass,segment:'infantil',weekdays:[1,2,3,4,5]}]})).status).toBe(200);
 });
 it('corrige nome preservando id aulas e disciplinas; protege unidade com horários',async()=>{
   const current=(await call('GET',`/teachers/${teacher}`)).body;
   const saved=await call('PUT',`/teachers/${teacher}`,{...current,name:'Nome corrigido'});expect(saved.status).toBe(200);expect(saved.body.id).toBe(teacher);expect(saved.body.subjectIds).toEqual(current.subjectIds);
   expect((await call('GET','/lessons')).body.some((l:any)=>l.teacherId===teacher)).toBe(true);
   expect((await call('PUT',`/teachers/${teacher}`,{...saved.body,unitIds:[jp],unitId:jp})).status).toBe(422);
 });
 it('confere referência sem trocar nome nem regência e exige confirmação de cadastro',async()=>{
   const ref=(await server.db.query<{id:number}>(`INSERT INTO payroll_references(unit_id,supplied_name,reference_items) VALUES($1,$2,$3::jsonb) RETURNING id`,[ce,'Nome da lista',JSON.stringify([{label:'Informática',kind:'technical',weeklyLessons:10}])]))[0];
   expect((await call('PUT',`/payroll-references/${ref.id}/resolve`,{teacherId:teacher})).status).toBe(200);
   const current=(await call('GET',`/teachers/${teacher}`)).body;expect(current.name).toBe('Nome corrigido');expect(current.payrollProfiles.find((p:any)=>p.unitId===ce).regencies).toHaveLength(1);expect(current.payrollProfiles.find((p:any)=>p.unitId===ce).references[0].weeklyLessons).toBe(10);
   expect((await call('PUT',`/payroll-references/${ref.id}/resolve`,{teacherId:teacher})).status).toBe(409);
 });
 it('cadastra e vincula referência em uma confirmação, sem duplicar em nova tentativa',async()=>{
   const ref=(await server.db.query<{id:number}>(`INSERT INTO payroll_references(unit_id,supplied_name,reference_items) VALUES($1,$2,$3::jsonb) RETURNING id`,[ce,'Professora Nova da Lista',JSON.stringify([{label:'História',kind:'regular',weeklyLessons:6}])]))[0];
   const path=`/payroll-references/${ref.id}/create-teacher`;
   expect((await call('POST',path,{})).status).toBe(422);
   const result=await call('POST',path,{confirmed:true});expect(result.status).toBe(201);
   expect(result.body.name).toBe('Professora Nova da Lista');expect(result.body.unitIds).toEqual([ce]);
   expect(result.body.payrollProfiles[0].references[0].weeklyLessons).toBe(6);
   expect((await call('GET','/payroll-references')).body.find((r:any)=>r.id===ref.id).teacherId).toBe(result.body.id);
   expect((await call('POST',path,{confirmed:true})).status).toBe(409);
 });
 it('bloqueia criar referência com nome existente inclusive de outra unidade',async()=>{
   const otherTeacher=await call('POST','/teachers',{name:'Professora Já Existente JP',unitId:jp,unitIds:[jp]});expect(otherTeacher.status).toBe(201);
   const ref=(await server.db.query<{id:number}>(`INSERT INTO payroll_references(unit_id,supplied_name,reference_items) VALUES($1,$2,$3::jsonb) RETURNING id`,[ce,'Professora Já Existente JP',JSON.stringify([{label:'História',kind:'regular',weeklyLessons:6}])]))[0];
   const before=(await call('GET','/teachers')).body.length;
   const result=await call('POST',`/payroll-references/${ref.id}/create-teacher`,{confirmed:true});expect(result.status).toBe(409);expect(result.body.error.code).toBe('duplicate_name');
   expect((await call('GET','/teachers')).body.length).toBe(before);
   expect((await call('GET','/payroll-references')).body.find((r:any)=>r.id===ref.id).teacherId).toBeNull();
 });
 it('impede homônimo não confirmado e preserva o cadastro existente',async()=>{
   const count=(await call('GET','/teachers')).body.length;
   const res=await call('POST','/teachers',{name:'Nome corrigido',unitId:ce,unitIds:[ce]});expect(res.status).toBe(409);expect(res.body.error.code).toBe('duplicate_name');
   expect((await call('GET','/teachers')).body.length).toBe(count);
   expect((await call('POST','/teachers',{name:'Nome corrigido',unitId:ce,unitIds:[ce],allowDuplicateName:true})).status).toBe(201);
   const current=(await call('GET',`/teachers/${teacher}`)).body;expect((await call('PUT',`/teachers/${teacher}`,{...current,notes:'Atualização sem criar outra pessoa'})).status).toBe(200);
 });
 it('coordenador só lê e edita o perfil da sua unidade, mesmo em professor compartilhado',async()=>{
   await upsertUser(server.db,'coord@teste.com','Coordenação','senha-teste-segura');await server.db.query("UPDATE users SET role='coordenador',unit_id=$1 WHERE email='coord@teste.com'",[ce]);
   const login=await server.anonymous('POST','/auth/login',{email:'coord@teste.com',password:'senha-teste-segura'});const cookie=login.headers.get('set-cookie')!.split(';')[0];
   const coord=(method:string,path:string,body?:unknown)=>server.anonymous(method,path,body,{Cookie:cookie});
   const forbiddenRef=(await server.db.query<{id:number}>(`INSERT INTO payroll_references(unit_id,supplied_name,reference_items) VALUES($1,$2,$3::jsonb) RETURNING id`,[jp,'Referência exclusiva JP',JSON.stringify([{label:'Inglês',kind:'regular',weeklyLessons:2}])]))[0];
   expect((await coord('POST',`/payroll-references/${forbiddenRef.id}/create-teacher`,{confirmed:true})).status).toBe(403);
   const read=await coord('GET',`/teachers/${teacher}`);expect(read.body.payrollProfiles.map((p:any)=>p.unitId)).toEqual([ce]);
   expect((await coord('PUT',`/teachers/${teacher}/payroll`,{unitId:jp,references:[],regencies:[]})).status).toBe(403);
   expect((await coord('PUT',`/teachers/${teacher}/payroll`,{unitId:ce,references:[],regencies:[]})).status).toBe(200);
   const all=(await call('GET',`/teachers/${teacher}`)).body;expect(all.payrollProfiles.find((p:any)=>p.unitId===jp).regencies).toHaveLength(1);
 });
});


describe('salvamento da carga fixa personalizada', () => {
  it('persiste horas e minutos e rejeita cargas inválidas', async () => {
    const payload = {unitId:ce,references:[],regencies:[{classId:ceClass,segment:'fund1',weekdays:[1,2,3,4,5],weeklyMinutes:1110}]};
    expect((await call('PUT',`/teachers/${teacher}/payroll`,payload)).status).toBe(200);
    const saved = (await call('GET',`/teachers/${teacher}`)).body;
    expect(saved.payrollProfiles.find((p:any)=>p.unitId===ce).regencies[0].weeklyMinutes).toBe(1110);
    for (const weeklyMinutes of [0,-1,10081,1.5]) {
      expect((await call('PUT',`/teachers/${teacher}/payroll`,{...payload,regencies:[{...payload.regencies[0],weeklyMinutes}]})).status).toBe(422);
    }
  });
});


it('salva e reativa a carga fixa preservando as horas configuradas', async () => {
  const input = {unitId:ce,references:[],regencies:[{classId:ceClass,segment:'fund1',weekdays:[1,2,3,4,5],weeklyMinutes:1350,enabled:false}]};
  expect((await call('PUT',`/teachers/${teacher}/payroll`,input)).status).toBe(200);
  const read = async () => (await call('GET',`/teachers/${teacher}`)).body.payrollProfiles.find((p:any)=>p.unitId===ce).regencies[0];
  expect(await read()).toMatchObject({enabled:false,weeklyMinutes:1350});
  input.regencies[0].enabled=true;
  expect((await call('PUT',`/teachers/${teacher}/payroll`,input)).status).toBe(200);
  expect(await read()).toMatchObject({enabled:true,weeklyMinutes:1350});
});


it('permite carga fixa em todos os segmentos cadastrados', async () => {
  for (const segment of ['infantil','fund1','fund2','medio','tecnico','multidisciplinar']) {
    const grade={infantil:'Educação Infantil',fund1:'Fund I',fund2:'Fund II',medio:'Ensino Médio',tecnico:'Técnico',multidisciplinar:'Multidisciplinar'}[segment];
    const classId=(await call('POST','/classes',{name:`Turma carga ${segment}`,grade,shift:'manha',unitId:ce})).body.id;
    const input={unitId:ce,references:[],regencies:[{classId,segment,weekdays:[1,2,3,4,5],weeklyMinutes:975,enabled:true}]};
    expect((await call('PUT',`/teachers/${teacher}/payroll`,input)).status).toBe(200);
    const saved=(await call('GET',`/teachers/${teacher}`)).body.payrollProfiles.find((p:any)=>p.unitId===ce).regencies[0];
    expect(saved).toMatchObject({segment,weeklyMinutes:975,enabled:true});
  }
});


it('lote altera apenas minutos e preserva modo, turma, dias, segmento e outra unidade; falha desfaz o lote', async () => {
  const a=(await call('POST','/teachers',{name:'Lote A',unitId:ce,unitIds:[ce,jp]})).body;
  const b=(await call('POST','/teachers',{name:'Lote B',unitId:ce,unitIds:[ce]})).body;
  const klass=(await call('POST','/classes',{name:'Turma lote',grade:'Fund I',shift:'manha',unitId:ce})).body;
  const initial={unitId:ce,references:[{label:'Referência',kind:'regular',weeklyLessons:3}],regencies:[{classId:klass.id,segment:'fund1',weekdays:[1,2,3],weeklyMinutes:1350,enabled:false}]};
  expect((await call('PUT',`/teachers/${a.id}/payroll`,initial)).status).toBe(200);
  expect((await call('PUT',`/teachers/${a.id}/payroll`,{unitId:jp,references:[],regencies:[],defaultWeeklyMinutes:777})).status).toBe(200);
  const payload={unitId:ce,teacherIds:[a.id,b.id],weeklyMinutes:1110};
  expect((await call('PUT','/teachers/payroll-hours/batch',payload)).body.updated).toBe(2);
  const read=async(id:number)=>(await call('GET',`/teachers/${id}`)).body.payrollProfiles;
  expect((await read(a.id)).find((p:any)=>p.unitId===ce)).toEqual({...initial,defaultWeeklyMinutes:1110,regencies:[{...initial.regencies[0],weeklyMinutes:1110}]});
  expect((await read(a.id)).find((p:any)=>p.unitId===jp).defaultWeeklyMinutes).toBe(777);
  expect((await read(b.id)).find((p:any)=>p.unitId===ce)).toMatchObject({defaultWeeklyMinutes:1110,regencies:[]});
  expect((await call('PUT','/teachers/payroll-hours/batch',{...payload,teacherIds:[a.id,99999999],weeklyMinutes:900})).status).toBe(422);
  expect((await read(a.id)).find((p:any)=>p.unitId===ce).regencies[0].weeklyMinutes).toBe(1110);
  expect((await call('PUT','/teachers/payroll-hours/batch',{...payload,weeklyMinutes:0})).status).toBe(422);
  await upsertUser(server.db,'lote-coord@teste.com','Coordenador lote','senha-teste-segura');
  await server.db.query("UPDATE users SET role='coordenador',unit_id=$1 WHERE email='lote-coord@teste.com'",[ce]);
  const login=await server.anonymous('POST','/auth/login',{email:'lote-coord@teste.com',password:'senha-teste-segura'});
  const cookie=login.headers.get('set-cookie')!.split(';')[0];
  expect((await server.anonymous('PUT','/teachers/payroll-hours/batch',{...payload,unitId:jp},{Cookie:cookie})).status).toBe(403);
});

describe('regência após remover aulas da turma',()=>{
 it('mantém a carga enquanto resta aula, desativa ao excluir a última e preserva outros vínculos',async()=>{
   const t=(await call('POST','/teachers',{name:'Regente removida',unitId:ce,unitIds:[ce]})).body.id;
   const c=(await call('POST','/classes',{name:'Turma troca de regente',grade:'Fund I',shift:'manha',unitId:ce})).body.id;
   const input={teacherId:t,classId:c,subjectId:subject,weekday:4,start:'07:00',end:'07:50'};
   const a=(await call('POST','/lessons',input)).body.lesson.id;
   const b=(await call('POST','/lessons',{...input,weekday:5})).body.lesson.id;
   const profile={unitId:ce,references:[],regencies:[{classId:c,segment:'fund1',weekdays:[1,2,3,4,5],weeklyMinutes:1350}]};
   expect((await call('PUT',`/teachers/${t}/payroll`,profile)).status).toBe(200);
   expect((await call('DELETE',`/lessons/${a}`)).status).toBe(204);
   expect((await call('GET',`/teachers/${t}`)).body.payrollProfiles[0].regencies[0].enabled).not.toBe(false);
   expect((await call('POST','/lessons/batch',{removeIds:[b],updates:[],creates:[{...input,weekday:3}]})).status).toBe(200);
   expect((await call('GET',`/teachers/${t}`)).body.payrollProfiles[0].regencies[0].enabled).not.toBe(false);
   const last=(await call('GET','/lessons')).body.find((l:any)=>l.teacherId===t&&l.classId===c);
   expect((await call('PUT',`/lessons/${last.id}`,{...input,weekday:3,teacherId:other})).status).toBe(200);
   const after=(await call('GET',`/teachers/${t}`)).body.payrollProfiles[0].regencies[0];
   expect(after).toMatchObject({classId:c,weeklyMinutes:1350,enabled:false});
 });
});

describe('definir regentes pelo cadastro de turmas',()=>{
 it('salva várias turmas juntas, troca a regente sem duplicar e desfaz tudo se uma linha for inválida',async()=>{
   const t=(await call('POST','/teachers',{name:'Regente seleção rápida',unitId:ce,unitIds:[ce,jp]})).body.id;
   const replacement=(await call('POST','/teachers',{name:'Regente substituta rápida',unitId:ce,unitIds:[ce]})).body.id;
   const a=(await call('POST','/classes',{name:'1º ano Fund I lote CE',grade:'Fund I',shift:'manha',unitId:ce})).body.id;
   const b=(await call('POST','/classes',{name:'1º ano Fund I lote JP',grade:'Fund I',shift:'manha',unitId:jp})).body.id;
   expect((await call('POST','/classes/regents/batch',{assignments:[{classId:a,teacherId:t},{classId:b,teacherId:t}]})).body.updated).toBe(2);
   const entries=(await call('GET',`/teachers/${t}`)).body.payrollProfiles.flatMap((p:any)=>p.regencies);
   expect(entries).toHaveLength(2);expect(entries.every((g:any)=>g.enabled&&g.weeklyMinutes===1350&&g.segment==='fund1')).toBe(true);
   expect((await call('POST','/classes/regents/batch',{assignments:[{classId:a,teacherIds:[t,replacement],weeklyMinutes:1215}]})).status).toBe(200);
   for(const id of [t,replacement]) {
     const profiles=(await call('GET',`/teachers/${id}`)).body.payrollProfiles;
     expect(profiles.flatMap((p:any)=>p.regencies).find((g:any)=>g.classId===a)).toMatchObject({enabled:true,weeklyMinutes:1215});
   }
   expect((await call('POST','/classes/regents/batch',{assignments:[{classId:a,teacherIds:[t,t]}]})).status).toBe(422);
   expect((await call('POST','/classes/regents/batch',{assignments:[{classId:a,teacherIds:[t],weeklyMinutes:0}]})).status).toBe(422);
   expect((await call('PUT',`/classes/${a}/regent`,{teacherId:replacement})).status).toBe(200);
   const after=(await call('GET',`/teachers/${t}`)).body.payrollProfiles.flatMap((p:any)=>p.regencies);
   expect(after.find((g:any)=>g.classId===a).enabled).toBe(false);expect(after.find((g:any)=>g.classId===b).enabled).toBe(true);
   expect((await call('POST','/classes/regents/batch',{assignments:[{classId:a,teacherId:t},{classId:b,teacherId:replacement}]})).status).toBe(422);
   const rolledBack=(await call('GET',`/teachers/${replacement}`)).body.payrollProfiles.flatMap((p:any)=>p.regencies);
   expect(rolledBack.find((g:any)=>g.classId===a).enabled).toBe(true);
   expect((await call('POST','/classes/regents/batch',{assignments:[{classId:a,teacherId:t},{classId:a,teacherId:replacement}]})).status).toBe(422);
 });
});


describe('corrigir regências após mudança de turma',()=>{
 it('ignora referência vazia sem perder a carga e explica referência incompleta',async()=>{
  const t=(await call('POST','/teachers',{name:'Regente formulário vazio',unitId:ce,unitIds:[ce]})).body.id;
  const c=(await call('POST','/classes',{name:'2º ano Fund I referências',grade:'Fund I',shift:'tarde',unitId:ce})).body.id;
  const input={unitId:ce,references:[{label:'',kind:'regular',weeklyLessons:0}],regencies:[{classId:c,segment:'infantil',weeklyMinutes:1350,weekdays:[1,2,3,4,5]}]};
  const result=await call('PUT',`/teachers/${t}/payroll`,input);expect(result.status).toBe(200);
  expect(result.body.payrollProfiles[0]).toMatchObject({references:[],regencies:[{classId:c,segment:'fund1',weeklyMinutes:1350}]});
  const invalid=await call('PUT',`/teachers/${t}/payroll`,{...input,references:[{label:'',kind:'regular',weeklyLessons:4}]});expect(invalid.status).toBe(422);expect(JSON.stringify(invalid.body)).toContain('disciplina/curso');
 });
 it('troca regente, permite retirar a última e preserva aulas, referências e outra unidade',async()=>{
  const t=(await call('POST','/teachers',{name:'Regente antiga CE JP',unitId:ce,unitIds:[ce,jp]})).body.id;
  const n=(await call('POST','/teachers',{name:'Regente nova CE',unitId:ce,unitIds:[ce]})).body.id;
  const c=(await call('POST','/classes',{name:'PRÉ II TARDE CE teste',grade:'Pré II',shift:'tarde',unitId:ce})).body.id;
  const j=(await call('POST','/classes',{name:'Maternal JP teste',grade:'Educação Infantil',shift:'manha',unitId:jp})).body.id;
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c,teacherIds:[t]},{classId:j,teacherIds:[t]}]})).status).toBe(200);
  expect((await call('GET',`/teachers/${t}`)).body.payrollProfiles.flatMap((p:any)=>p.regencies).every((r:any)=>r.segment==='infantil'&&r.weeklyMinutes===1200)).toBe(true);
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c,teacherIds:[n]}]})).status).toBe(200);
  let old=(await call('GET',`/teachers/${t}`)).body.payrollProfiles.flatMap((p:any)=>p.regencies);expect(old.find((r:any)=>r.classId===c).enabled).toBe(false);expect(old.find((r:any)=>r.classId===j).enabled).toBe(true);
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c,teacherIds:[n],enabled:false,weeklyMinutes:1200}]})).status).toBe(200);
  expect((await call('GET',`/teachers/${n}`)).body.payrollProfiles[0].regencies[0]).toMatchObject({enabled:false,weeklyMinutes:1200});
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c,teacherIds:[n],enabled:true,weeklyMinutes:1200}]})).status).toBe(200);
  expect((await call('GET',`/teachers/${n}`)).body.payrollProfiles[0].regencies[0].enabled).toBe(true);
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c,teacherIds:[]}]})).status).toBe(200);
  expect((await call('GET',`/teachers/${n}`)).body.payrollProfiles[0].regencies[0].enabled).toBe(false);
 });
 it('permite editar ou remover regência existente compartilhada sem conflito com a outra professora',async()=>{
  const a=(await call('POST','/teachers',{name:'Regência conjunta A',unitId:ce,unitIds:[ce]})).body.id;
  const b=(await call('POST','/teachers',{name:'Regência conjunta B',unitId:ce,unitIds:[ce]})).body.id;
  const c=(await call('POST','/classes',{name:'3º ano Fund I conjunto',grade:'Fund I',shift:'tarde',unitId:ce})).body.id;
  expect((await call('POST','/classes/regents/batch',{assignments:[{classId:c,teacherIds:[a,b]}]})).status).toBe(200);
  const profile=(await call('GET',`/teachers/${a}`)).body.payrollProfiles[0];profile.regencies[0].weeklyMinutes=1200;
  expect((await call('PUT',`/teachers/${a}/payroll`,profile)).status).toBe(200);
  expect((await call('PUT',`/teachers/${a}/payroll`,{...profile,regencies:[]})).status).toBe(200);
  expect((await call('GET',`/teachers/${b}`)).body.payrollProfiles[0].regencies[0].enabled).toBe(true);
 });
});
