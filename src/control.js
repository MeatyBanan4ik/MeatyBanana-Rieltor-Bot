import { validateFilters } from './config.js';
import { matchesFilters } from './filters.js';
import { CITY_PRESETS } from './providers/index.js';
import { sourceScope } from './monitor.js';

const plain = value => String(value ?? '').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const list = text => text.trim()==='-' ? [] : text.split(',').map(s=>s.trim()).filter(Boolean);
const menu = {inline_keyboard:[
  [{text:'🏙 Город',callback_data:'edit:city'},{text:'🏘 ЖК',callback_data:'edit:jk'}],
  [{text:'📍 Улица',callback_data:'edit:street'},{text:'💰 Цена',callback_data:'edit:price'}],
  [{text:'⏱ Интервал',callback_data:'edit:interval'},{text:'📊 Статус',callback_data:'status'}],
  [{text:'🔎 Показать найденные',callback_data:'recent'}],
  [{text:'👥 Получатели',callback_data:'users'}]
]};

export class Control {
  constructor({config,store,telegram,monitor}) { Object.assign(this,{config,store,telegram,monitor}); }
  async reply(chatId,text,extra={}) {
    return this.telegram.call('sendMessage',{chat_id:chatId,text,parse_mode:'HTML',link_preview_options:{is_disabled:true},...extra});
  }
  isAllowed(chatId) { return this.monitor.settings().telegram.chatIds.map(String).includes(String(chatId)); }
  isAdmin(chatId) { return this.config.telegram.adminChatIds.map(String).includes(String(chatId)); }
  save(patch) { this.store.set('runtime',{...this.store.get('runtime',{}),...patch}); }
  async usersMenu(chatId) {
    const directory=this.store.get('users',{});
    const recipients=this.monitor.settings().telegram.chatIds;
    const entries=Object.entries(directory).sort(([a],[b])=>a.localeCompare(b));
    const buttons=entries.slice(0,80).map(([id,user])=>[{
      text:`${recipients.includes(id)?'✅':'➕'} ${String(user.name||id).slice(0,30)} ${user.username?'@'+user.username:''} (${id})`.slice(0,100),
      callback_data:`user:${recipients.includes(id)?'remove':'add'}:${id}`
    }]);
    return this.reply(chatId,`<b>Получатели</b>\nВключено: ${recipients.length}. В списке — пользователи, которые нажали Start в боте. Нажми имя, чтобы включить или отключить рассылку. Администратор остаётся получателем.${entries.length>80?'\nПоказаны первые 80; /add ID и /remove ID доступны для остальных.':''}${!entries.length?'\nПока список пуст. Передай пользователям ссылку на бота и попроси нажать Start.':''}`,buttons.length?{reply_markup:{inline_keyboard:buttons}}:{});
  }
  filtersText() {
    const s=this.monitor.settings(), f=s.filters;
    return `<b>Фильтры аренды</b>\nГород: ${plain(f.cities.join(', ') || 'любой в поисковой выдаче')}\nЖК: ${plain(f.residentialComplexes.join(', ') || 'любой')}\nУлица: ${plain(f.streets.join(', ') || 'любая')}\nЖК/улица: ${f.locationMatch==='all'?'оба условия':'любое из условий'}\nЦена: ${f.minPrice??'—'}–${f.maxPrice??'—'} ${plain(f.currency??'')}\nПроверка: ${s.pollIntervalSeconds} сек.\n\nНастройки общие для всех получателей. Изменяет администратор.\n/filters — меню · /help — команды`;
  }
  async handle(update) {
    const callback=update.callback_query;
    const message=update.message ?? callback?.message;
    if (!message?.chat) return;
    const chatId=String(message.chat.id);
    const actorId=String(callback?.from?.id ?? message.from?.id ?? '');
    // In groups the actor must also be an administrator's configured private chat ID.
    const admin=this.isAdmin(actorId) && (this.isAllowed(chatId)||this.isAdmin(chatId));
    if(callback) await this.telegram.call('answerCallbackQuery',{callback_query_id:callback.id});
    const start=/^\/(start|id)(?:@\w+)?(?:\s|$)/.test(message.text??'');
    if(!callback && start && message.chat.type==='private' && chatId===actorId) {
      const directory=this.store.get('users',{});
      directory[chatId]={name:[message.from?.first_name,message.from?.last_name].filter(Boolean).join(' ')||message.chat.first_name||chatId,username:message.from?.username??message.chat.username??''};
      this.store.set('users',directory);
    }
    if (!this.isAllowed(chatId) && !this.isAdmin(chatId)) {
      if (start) await this.reply(chatId,`Твой chat ID: <code>${plain(chatId)}</code>\nЗаявка сохранена. Администратор может включить рассылку через /users.`);
      return;
    }
    if(callback?.data?.startsWith('user:')) {
      if(!admin) return this.reply(chatId,'Управлять получателями может только администратор.');
      const match=/^user:(add|remove):(-?\d+)$/.exec(callback.data);
      if(!match) return;
      return this.changeRecipient(chatId,match[1],match[2]);
    }
    let text=message.text??'';
    if(callback) text=callback.data?.startsWith('edit:') ? `/${callback.data.slice(5)}` : `/${callback.data}`;
    if (!text.startsWith('/')) {
      const pending=this.store.get(`input:${chatId}`,null);
      if(!admin || !pending) return;
      text=`/${pending} ${text}`;
    }
    const parsed=/^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
    if(!parsed) return;
    const [,command,arg='']=parsed;
    if(command==='id') return this.reply(chatId,`Chat ID: <code>${plain(chatId)}</code>`);
    if(command==='start'||command==='filters') return this.reply(chatId,this.filtersText(),{reply_markup:menu});
    if(command==='help') return this.reply(chatId,
      '<b>Поиск квартиры</b>\n/filters — настройки с кнопками\n/users — выбрать получателей (администратор)\n/city Одесса — город и поисковые страницы\n/jk Одесские традиции, Одеські традиції — ЖК\n/street Академика Воробьёва — улица\n/jk - или /street - — убрать фильтр\n/match any или all — ЖК ИЛИ/И улица\n/price 10000 20000 UAH — диапазон\n/price off — убрать цену\n/interval 60 — проверка каждые 60–300 секунд\n/exclude посуточно, подобово — исключения\n/sources — страницы поиска\n/source domria|lun|olx URL — заменить страницу поиска\n/recent — до 10 найденных совпадений без повторов\n/status — состояние источников и очереди\n/pause · /resume — остановить/продолжить\n/cancel — отменить ввод\n\nСначала получатель должен нажать Start. Настройки общие. Новые объявления определяются по первому появлению в выдаче.');
    if(command==='status') {
      const state=[...this.monitor.health.entries()].map(([id,h])=>`${plain(id)}: ${plain(h.error??`найдено ${h.found??0}`)}${h.checkedAt?` (${new Date(h.checkedAt).toLocaleTimeString('ru-RU')})`:''}`).join('\n')||'Проверка ещё не завершилась.';
      return this.reply(chatId,`${this.store.get('paused',false)?'⏸ Пауза':'▶️ Работает'}\n${state}\nОчередь: ${plain(JSON.stringify(this.store.counts()))}\n${this.store.counts().some(s=>s.status==='unknown')?'Есть доставки с неизвестным результатом. Проверь чат; /retry_unknown confirm может повторить их.':''}`);
    }
    if(command==='sources') return this.reply(chatId,this.monitor.settings().sources.map(s=>`${plain(s.id)} (${s.enabled?'вкл':'выкл'}):\n${s.searchUrls.map(plain).join('\n')}`).join('\n\n'));
    if(command==='recent') {
      const settings=this.monitor.settings();
      const listings=this.store.recent(1000).filter(l=>matchesFilters(l,settings.filters)&&settings.sources.some(s=>s.enabled&&s.id===l.source&&(!l.searchScope||sourceScope(s)===l.searchScope))).slice(0,10);
      for(const listing of listings) this.store.enqueue(chatId,listing);
      await this.reply(chatId,`Совпадений в сохранённых объявлениях: ${listings.length}. Уже отправленные повторяться не будут.`);
      return this.monitor.deliver();
    }
    if(!admin) return this.reply(chatId,'Изменять общие настройки может только администратор.');
    if(command==='users') return this.usersMenu(chatId);
    if(command==='add'||command==='remove') return this.changeRecipient(chatId,command,arg.trim());
    if(command==='cancel') { this.store.set(`input:${chatId}`,null); return this.reply(chatId,'Ввод отменён.'); }
    if(command==='pause'||command==='resume') {
      this.store.set('paused',command==='pause'); return this.reply(chatId,command==='pause'?'Мониторинг и отправка приостановлены.':'Мониторинг продолжится.');
    }
    if(command==='retry_unknown') {
      if(arg!=='confirm') return this.reply(chatId,'Сначала проверь чат: Telegram мог принять эти сообщения до обрыва связи. Для повторной отправки: /retry_unknown confirm');
      return this.reply(chatId,`В очередь возвращено: ${this.store.retryUnknown()}.`);
    }
    const prompts={city:`Введи город: ${CITY_PRESETS.map(c=>c.name).join(', ')}. Для другого города: /source для каждого сайта, затем /city название.`,jk:'Введи ЖК через запятую или - для очистки.',street:'Введи улицы через запятую или - для очистки.',price:'Введи минимум максимум валюту: 10000 20000 UAH. Убрать: off.',interval:'Введи интервал проверки в секундах: 60–300.',exclude:'Введи исключаемые слова через запятую или -.',match:'Введи any (ЖК или улица) либо all (оба условия).'};
    if(!arg && prompts[command]) { this.store.set(`input:${chatId}`,command); return this.reply(chatId,prompts[command]); }
    try {
      const settings=this.monitor.settings();
      let filters={...settings.filters};
      let note='';
      if(command==='city') {
        const city=CITY_PRESETS.find(c=>[c.name,...c.aliases].some(a=>a.toLocaleLowerCase()===arg.toLocaleLowerCase()));
        if(city) {
          const sources=settings.sources.map(s=>({...s,searchUrls:city.searchUrls[s.kind]}));
          this.save({sources,filters:validateFilters({...filters,cities:[city.name]})});
          this.monitor.health.clear();
          note='Поисковые страницы переключены на выбранный город. Проверь ЖК/улицы — они сохранены.';
        } else {
          // Unknown towns need explicit URLs; never silently retain another city's search scope.
          const confirmed=this.store.get('customSourceCities',{});
          if(!settings.sources.filter(s=>s.enabled).every(s=>confirmed[s.id]===arg.toLocaleLowerCase()))
            throw new Error(`Для этого города сначала задай страницы всех включённых источников: /source domria ${arg} | URL (аналогично lun и olx), затем /city ${arg}`);
          this.save({filters:validateFilters({...filters,cities:[arg]})});
        }
      } else if(['jk','street','exclude','match','price'].includes(command)) {
        if(command==='jk') filters.residentialComplexes=list(arg);
        if(command==='street') filters.streets=list(arg);
        if(command==='exclude') filters.excludeKeywords=list(arg);
        if(command==='match') filters.locationMatch=arg;
        if(command==='price') {
          delete filters.minPrice; delete filters.maxPrice; delete filters.currency;
          if(arg!=='off') {
            const parts=arg.split(/\s+/);
            if(parts.length!==3) throw new Error('Формат: /price 10000 20000 UAH или /price off');
            [filters.minPrice,filters.maxPrice,filters.currency]=[Number(parts[0]),Number(parts[1]),parts[2]];
          }
        }
        this.save({filters:validateFilters(filters)});
      } else if(command==='interval') {
        const seconds=Number(arg);
        if(!Number.isInteger(seconds)||seconds<60||seconds>300) throw new Error('Интервал должен быть 60–300 секунд.');
        this.save({pollIntervalSeconds:seconds});
      } else if(command==='source') {
        const match=/^(domria|lun|olx)\s+(?:(.+?)\s*\|\s*)?(https:\/\/\S+)$/.exec(arg);
        if(!match) throw new Error('Формат: /source domria URL или /source domria Название города | URL');
        const [,kind,customCity,url]=match;
        const host=new URL(url).hostname;
        const allowed={domria:['dom.ria.com'],lun:['lun.ua'],olx:['olx.ua','www.olx.ua']};
        if(!allowed[kind].includes(host)||new URL(url).username||new URL(url).password) throw new Error('Нужна HTTPS-ссылка выбранного сайта.');
        const sources=settings.sources.map(s=>s.kind===kind?{...s,searchUrls:[url]}:s);
        if(!sources.some(s=>s.kind===kind)) throw new Error('Этот источник отсутствует в config.json.');
        this.save({sources}); this.monitor.health.clear();
        const custom=this.store.get('customSourceCities',{});
        for(const s of sources.filter(s=>s.kind===kind)) custom[s.id]=(customCity??'').toLocaleLowerCase();
        this.store.set('customSourceCities',custom);
        note='Ссылка сохранена. Выбирай долгосрочную аренду квартир и сортировку по новым. Первый обход новой выдачи использует настройку firstRun.';
      } else return this.reply(chatId,'Неизвестная команда. /help');
      this.store.set(`input:${chatId}`,null);
      await this.reply(chatId,`${this.filtersText()}${note?'\n\n'+plain(note):''}`,{reply_markup:menu});
    } catch(error) { await this.reply(chatId,`Не сохранено: ${plain(error.message)}`); }
  }
  async changeRecipient(chatId,action,target) {
    if(!/^[1-9]\d*$/.test(target)||!this.store.get('users',{})[target]) return this.reply(chatId,'Сначала пользователь должен нажать Start в этом боте. Затем выбери его через /users.');
    if(this.isAdmin(target)) return this.reply(chatId,'Администратор всегда остаётся получателем.');
    const recipients=new Set(this.monitor.settings().telegram.chatIds);
    if(action==='add') recipients.add(target); else recipients.delete(target);
    this.store.set('recipients',[...recipients]);
    return this.usersMenu(chatId);
  }
}
