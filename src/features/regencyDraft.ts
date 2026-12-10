/** Uma escolha incompleta não pode bloquear as outras nem virar uma remoção silenciosa. */
export function partitionRegencyDraft(draft:Record<number,number[]>,modes:Record<number,boolean>,validLoad:boolean) {
 const entries=Object.entries(draft);
 const pendingIds=entries.filter(([id,names])=>modes[Number(id)]!==false&&(!names.length||!validLoad)).map(([id])=>Number(id));
 const pending=new Set(pendingIds);
 return {pendingIds,ready:entries.filter(([id])=>!pending.has(Number(id)))};
}
