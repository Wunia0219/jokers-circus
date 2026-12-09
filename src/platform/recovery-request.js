export const recoveryEpoch=value=>typeof value==='string'&&/^r3-[a-f0-9]{32}$/.test(value);
export const recoveryRequest=(epoch,uuid)=>recoveryEpoch(epoch)?epoch+'-'+uuid:uuid;
