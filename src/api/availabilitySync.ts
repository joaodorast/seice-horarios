import type { QueryClient } from '@tanstack/react-query';
const KEY='seice:teacher-availability-changed';
/** Notifica outras abas sem expor os horários nem recarregar formulários abertos. */
export function notifyAvailabilityChange(teacherId:number) {
 if(typeof window==='undefined')return;
 try{window.localStorage.setItem(KEY,JSON.stringify({teacherId,changedAt:Date.now(),nonce:Math.random()}));}catch{/* A atualização ao voltar à aba continua disponível. */}
}
export function installAvailabilitySync(client:Pick<QueryClient,'invalidateQueries'>) {
 if(typeof window==='undefined')return ()=>{};
 const receive=(event:StorageEvent)=>{if(event.key===KEY&&event.newValue)void client.invalidateQueries({queryKey:['teachers']});};
 window.addEventListener('storage',receive);
 return ()=>window.removeEventListener('storage',receive);
}
