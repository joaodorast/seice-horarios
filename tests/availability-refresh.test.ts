import{afterAll,beforeAll,it,expect}from'vitest';import{startTestServer,type TestServer}from'./helpers';import{validateLesson}from'../shared/conflicts';let s:TestServer;
beforeAll(async()=>{s=await startTestServer();});afterAll(()=>s.close());
it('ampliar saída de 09h10 para 12h50 libera quinto e sexto tempos sem exigir Dia todo',async()=>{
 const call=s.call;const teacher=(await call('POST','/teachers',{name:'Ana disponibilidade atualizada'})).body.id;const c=(await call('POST','/classes',{name:'Administração disponibilidade',grade:'Técnico',shift:'manha'})).body.id;
 await call('PUT',`/teachers/${teacher}/availability`,{slots:[{weekday:1,start:'07:30',end:'09:10'}]});
 const cached=(await call('GET',`/teachers/${teacher}`)).body;const input={teacherId:teacher,classId:c,subjectId:null,weekday:1,start:'11:10',end:'12:00'};
 expect((await call('POST','/lessons',input)).status).toBe(409);
 expect((await call('PUT',`/teachers/${teacher}/availability`,{slots:[{weekday:1,start:'07:30',end:'12:50'}]})).status).toBe(200);
 const fresh=(await call('GET',`/teachers/${teacher}`)).body;const ctx:any={teachers:[cached],classes:[(await call('GET',`/classes/${c}`)).body],subjects:[],periods:[],lessons:[],settings:(await call('GET','/settings')).body};
 expect(validateLesson(input as any,ctx).some(i=>i.code==='teacher-unavailable')).toBe(true);expect(validateLesson(input as any,{...ctx,teachers:[fresh]}).some(i=>i.code==='teacher-unavailable')).toBe(false);
 expect((await call('POST','/lessons',input)).status).toBe(201);expect((await call('POST','/lessons',{...input,start:'12:00',end:'12:50'})).status).toBe(201);
 expect((await call('POST','/lessons',{...input,start:'13:00',end:'13:50'})).status).toBe(409);
});
