import { openSync,readFileSync,writeFileSync,closeSync,unlinkSync,mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function acquireLock(path) {
  mkdirSync(dirname(path),{recursive:true});
  let descriptor;
  try { descriptor=openSync(path,'wx'); }
  catch(error) {
    if(error.code!=='EEXIST') throw error;
    const pid=Number(readFileSync(path,'utf8'));
    let alive=true;
    if(Number.isSafeInteger(pid)&&pid>0) {
      try { process.kill(pid,0); } catch(error) { if(error.code==='ESRCH') alive=false; }
    }
    if(alive) throw new Error(`Another bot process owns ${path}. Stop it before starting another instance.`);
    unlinkSync(path);
    descriptor=openSync(path,'wx');
  }
  writeFileSync(descriptor,String(process.pid));
  closeSync(descriptor);
  return () => { try { if(readFileSync(path,'utf8')===String(process.pid)) unlinkSync(path); } catch {} };
}
