// Rebuild the same relational recovery image in offline SQLite and in an isolated Worker drill.
export const schema='CREATE TABLE metadata(value TEXT NOT NULL); CREATE TABLE wallets(guild TEXT,user TEXT,value TEXT NOT NULL,PRIMARY KEY(guild,user)); CREATE TABLE receipts(guild TEXT,key TEXT,user TEXT,fingerprint TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(guild,key),FOREIGN KEY(guild,user) REFERENCES wallets); CREATE TABLE resets(guild TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(guild,key));';
export function restoreRows(db,s,lifetimes){
      const {players,resets,...header}=s;db.prepare('INSERT INTO metadata VALUES(?)').run(JSON.stringify(header));
      const eligible=(g,u)=>playersByOwner.get(g+'/'+u)?.sinceDeparture===lifetimes.get(g+'/'+u)&&lifetimes.has(g+'/'+u);
      const playersByOwner=new Map(players.map(p=>[p.guild+'/'+p.user,p]));
      const add=db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?)');
      for(const p of players){
        if(!eligible(p.guild,p.user))continue;
        const {spins,duelReceipts,grants,reversals,...state}=p;
        const refs=list=>list.map(o=>{add.run(p.guild,o.key,p.user,o.fingerprint,JSON.stringify(o.result));return o.key;});
        // Insert the owner before its receipts. Store keys only in the secondary lists.
        db.prepare('INSERT INTO wallets VALUES(?,?,?)').run(p.guild,p.user,'{}');
        db.prepare('UPDATE wallets SET value=? WHERE guild=? AND user=?').run(JSON.stringify({...state,
          spins:spins.map(o=>({key:refs([o])[0],sequence:o.sequence})),duelReceipts:refs(duelReceipts),
          grants:grants.map(g=>({key:refs([g.receipt])[0],details:g.details,entryId:g.receipt.result.entry.id,reversed:g.reversed})),
          reversals:reversals.map(r=>({key:refs([r.receipt])[0],details:r.details,originalAmount:r.originalAmount}))}),p.guild,p.user);
      }
      for(const r of resets)db.prepare('INSERT INTO resets VALUES(?,?,?)').run(r.guild,r.key,JSON.stringify({...r,entries:r.entries.filter(e=>eligible(r.guild,e.user))}));
}
