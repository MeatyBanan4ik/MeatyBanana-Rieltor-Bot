import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { Monitor } from './monitor.js';
import { Control } from './control.js';
import { TelegramClient } from './telegram.js';
import { acquireLock } from './lock.js';
import { createProvider } from './providers/index.js';
import { makeFetcher } from './http.js';
import { matchesFilters } from './filters.js';
import { createProxyPool } from './proxy.js';

const args=process.argv.slice(2);
const configIndex=args.indexOf('--config');
const configPath=configIndex>=0?args[configIndex+1]:'config.json';
const modes=['--check','--dry-run','--chat-ids','--once'];
const mode=modes.find(m=>args.includes(m));
const log={info:message=>console.log(`${new Date().toISOString()} ${message}`),warn:message=>console.warn(`${new Date().toISOString()} ${message}`)};

async function main() {
  if(args.includes('--help')) {
    console.log('node --env-file-if-exists=.env src/main.js [--config config.json] [--check|--dry-run|--chat-ids|--once]\n--check: validate config only; --dry-run: read sources without Telegram or database writes.');
    return;
  }
  const config=loadConfig(configPath,process.env,{requireTelegram:!['--check','--dry-run','--chat-ids'].includes(mode)});
  if(mode==='--check') { log.info(`Configuration OK. Sources: ${config.sources.filter(s=>s.enabled).map(s=>s.id).join(', ')}; interval ${config.pollIntervalSeconds}s.${config.proxy.enabled?` Proxies: ${config.proxy.entries.length} configured, ${config.proxy.sources.length} sources, ${config.proxy.listUrls.length} lists.`:''}`); return; }
  const proxyPool=createProxyPool(config.proxy,{log});
  if(mode==='--dry-run') {
    await proxyPool?.refresh();
    const outcomes=await Promise.all(config.sources.filter(s=>s.enabled).map(async source=> {
      const provider=createProvider({...source,maxPages:1,maxListings:3},{fetchPage:makeFetcher({timeoutMs:config.requestTimeoutMs,delayMs:source.requestDelayMs,connectTimeoutMs:config.proxy.connectTimeoutMs,proxy:source.proxy===false?null:proxyPool?.route(source.id)}),log});
      try {
        const refs=await provider.discover();
        log.info(`[${source.id}] ${refs.length} sample listings`);
        for(const ref of refs.slice(0,2)) {
          const item=await provider.hydrate(ref);
          console.log(JSON.stringify({source:source.id,id:item.id,title:item.title,price:item.price,currency:item.currency,city:item.city,address:item.address,residentialComplex:item.residentialComplex,photos:item.photos.length,descriptionLength:item.description?.length??0,matches:matchesFilters(item,config.filters),url:item.url},null,2));
        }
        return true;
      } catch(error) { log.warn(`[${source.id}] ${error.message}`); return false; }
    }));
    if(outcomes.some(ok=>!ok)) process.exitCode=2;
    return;
  }
  const telegram=new TelegramClient({token:config.telegram.token,mode:config.telegram.mode});
  const release=acquireLock(`${config.databasePath}.lock`);
  let store;
  try {
    if(mode==='--chat-ids') {
      console.log('Нажмите Start в вашем боте. Ожидание новых сообщений до 25 секунд…');
      const updates=await telegram.getUpdates({timeout:25,allowed_updates:['message']});
      const chats=new Map(updates.filter(u=>u.message?.chat).map(u=>[String(u.message.chat.id),u.message.chat]));
      for(const [id,chat] of chats) console.log(`${id}\t${chat.title??chat.username??chat.first_name??''}`);
      if(!chats.size) console.log('Нет сообщений. Нажмите Start или отправьте /id и повторите команду.');
      return;
    }
    await telegram.getMe();
    await telegram.call('setMyCommands',{commands:[
      {command:'filters',description:'Фильтры квартир и интервал'},
      {command:'users',description:'Выбрать получателей (администратор)'},
      {command:'recent',description:'Показать найденные квартиры'},
      {command:'status',description:'Состояние источников и рассылки'},
      {command:'help',description:'Все команды'},
      {command:'id',description:'Мой Telegram ID'}
    ]});
    store=new Store(config.databasePath);
    store.recoverInterrupted();
    const monitor=new Monitor({config,store,telegram,log,proxyPool});
    const control=new Control({config,store,telegram,monitor});
    if(mode==='--once') { await monitor.tick(); return; }
    let stopped=false;
    const stop=()=>{stopped=true;proxyPool?.close();log.info('Stopping after current requests finish…');};
    process.once('SIGINT',stop); process.once('SIGTERM',stop);
    const polling=async()=>{
      let offset=store.get('telegramOffset',0);
      while(!stopped) {
        try {
          const updates=await telegram.getUpdates({offset,timeout:25,allowed_updates:['message','callback_query']});
          for(const update of updates) {
            // Persist before handling so a process restart cannot replay a command.
            offset=update.update_id+1;store.set('telegramOffset',offset);
            try { await control.handle(update); } catch(error) { log.warn(`[control] ${error.message}`); }
          }
        } catch(error) {
          log.warn(`[updates] ${error.message}`);
          for(let n=0;n<Math.min(300,Math.max(5,error.retryAfter??5))&&!stopped;n++) await sleep(1000);
        }
      }
    };
    const monitoring=async()=>{
      let lastStarted=0;
      const alerted=new Map();
      while(!stopped) {
        if(Date.now()-lastStarted>=monitor.settings().pollIntervalSeconds*1000) {
          lastStarted=Date.now();
          if(proxyPool?.refreshDue()) proxyPool.refresh();
          await monitor.tick();
          for(const [id,health] of monitor.health) {
            const error=health.error??null;
            if(config.telegram.healthAlerts&&alerted.get(id)!==error&&(error||alerted.has(id))) {
              for(const chat of config.telegram.adminChatIds) {
                try { await control.reply(chat,`${id}: ${error?'ошибка источника. Проверь /status.':'источник снова доступен.'}`); }
                catch(e) { log.warn(`[health] ${e.message}`); }
              }
            }
            alerted.set(id,error);
          }
        } else await monitor.tick({scan:false});
        await sleep(1000);
      }
    };
    log.info('Bot started. Use /filters in Telegram. Ctrl+C to stop.');
    await Promise.all([polling(),monitoring()]);
  } finally { store?.close();release(); }
}

main().catch(error=>{console.error(`Error: ${error.message}`);process.exitCode=1;});
