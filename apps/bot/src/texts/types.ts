/**
 * Форма словаря реплик (задача 2.11).
 *
 * Инвариант 4 и §12.3 ТЗ: ни одной реплики бота в коде. §13.9 добавляет
 * требование менять тексты без выкладки — на четвёртом этапе их правит
 * админка, и тогда рядом с этим профилем встанет источник из базы.
 * Поэтому обращение к текстам идёт через `textsFor`, а не импортом
 * объекта: подменить источник позже можно будет, не трогая вызовы.
 *
 * §13.8 ТЗ: тон — это профиль, переключаемый на уровне пользователя.
 * Заказчик рассматривает более тёплый вариант второй версией, и он должен
 * добавляться сюда, а не в ядро разбора. Отсюда интерфейс: второй профиль
 * обязан заполнить те же поля, и забыть половину реплик не выйдет —
 * не соберётся сборка.
 *
 * Род бота женский — решение §13 ТЗ. Формы, зависящие от рода
 * пользователя, не используются: иначе пришлось бы спрашивать пол на
 * онбординге, а §13.1 запрещает любые вопросы до первой выгрузки.
 */

export interface TextProfile {
  readonly start: {
    /**
     * Первый экран целиком, вместе со ссылкой на политику (§13.1, §16).
     *
     * Одной функцией, а не двумя строками, которые склеиваются в коде:
     * §13.9 требует менять тексты без выкладки, а склейка в обработчике
     * означает, что порядок и отбивка живут в коде и без выкладки не
     * меняются.
     */
    readonly screen: (policyUrl: string) => string;
    /**
     * Приветствие вместе с первым вопросом опроса (задача 3.61).
     *
     * Отдельная строка, а не склейка в обработчике: реплика, собранная не
     * в словаре, нарушает инвариант 4.
     */
    readonly screenWithQuestion: (policyUrl: string, question: string) => string;
    readonly buttonVoice: string;
    readonly buttonText: string;
    readonly hintVoice: string;
    readonly hintText: string;
  };

  /**
   * Согласие на обработку данных — кнопкой «Согласна» (§16; решение
   * заказчицы 12.09.2026, ответ 13). До нажатия выгрузки не разбираются,
   * слова сохраняются и ждут. Это отступление от §13.1 её же ТЗ
   * («никаких опросов до первой выгрузки») по её слову.
   */
  readonly consent: {
    /**
     * Первый экран до согласия: приветствие, две ссылки — Политика и
     * само Согласие (правка заказчицы 14.09.2026, п. 2.2), 18+, кнопка.
     */
    readonly screen: (policyUrl: string, consentUrl: string) => string;
    readonly button: string;
    /** Человек написал раньше, чем нажал: слова сохранены, нужна кнопка. */
    readonly required: (policyUrl: string, consentUrl: string) => string;
    /** Нажал — опрос уже пройден или не ведётся: можно говорить. */
    readonly accepted: string;
  };

  readonly listening: {
    readonly acknowledged: string;
    readonly working: string;
    /**
     * Расшифровка не пришла в ожидаемый срок (серия голосовых
     * 18.09.2026, голос 4). SpeechKit в асинхронном режиме отдаёт текст
     * от секунды до десяти с лишним минут, и всё это время человек видел
     * «Секунду, слушаю запись» — не зная, ждать или перезаписывать.
     */
    readonly slow: string;
    readonly nothingHeard: string;
    /**
     * Не всё расшифровано: запись длиннее десяти минут или выгрузка
     * длиннее двадцати (§10.5 ТЗ).
     *
     * До 27.08.2026 обрезка уходила только в журнал: человек говорил
     * двадцать пять минут, получал разбор первых двадцати и не знал, что
     * остальное потеряно. §10.5 требует предупреждения, и требует
     * справедливо — молчание здесь выглядит как «бот меня не слушал».
     */
    readonly tooLong: string;
  };

  /**
   * Ответ на выгрузку по §13.2: признание одной фразой, ограниченный
   * список действий, одна фраза о том, что остальное сохранено, ровно
   * один вопрос, кнопки.
   *
   * Признание пишет модель — оно зависит от того, что человек наговорил.
   * Всё остальное здесь, потому что не зависит: список собирает фильтр
   * выдачи, а вопрос и кнопки одни и те же.
   */
  readonly answer: {
    /**
     * Замена признанию, когда модель нарушила правила §13.7 или §13.9.
     * Нейтральная фраза хуже удачной, но лучше запрещённой.
     */
    readonly acknowledgementFallback: string;
    /** То же, когда в выгрузке есть эмоция: §13.7 требует одной строки. */
    readonly acknowledgementTiredFallback: string;
    /**
     * Открытие длинной выгрузки (от пяти дел) — с фирменным 🤍: «после
     * длинной выгрузки, когда хочется мягко завершить контакт» (её правило
     * 16.09.2026). При высказанном состоянии не используется.
     */
    readonly acknowledgementLong: string;
    /**
     * Открытия по силе эмоции (её текст «про эмоции», 16.09.2026); силу
     * узнаёт код по сказанному (`presenter/mood.ts`). Лёгкая усталость —
     * тепло, с 😮‍💨: «Да, на сегодня уже многовато…»; лёгкая досада — с
     * 🙃: «Понимаю…»; сильная — спокойно, без юмора и эмодзи: «Вижу,
     * сейчас тяжело.» Счёт дел идёт следом, как и у остальных.
     */
    readonly acknowledgementTired: string;
    readonly acknowledgementAnnoyed: string;
    readonly acknowledgementHeavy: string;
    /**
     * Счёт дел следом за открытием (характер бота, 16.09.2026): «Записала
     * 6 дел и разложила по местам.» Подстановка — уже склонённая: «1
     * дело», «2 дела», «5 дел»; считает код, не модель.
     */
    readonly acknowledgementTasks: (tasks: string) => string;
    /**
     * Дела и желания вместе (решение Никиты, 17.09.2026): «Записала 6 дел
     * и 3 желания, разложила по местам.» Без желаний — образец выше.
     */
    readonly acknowledgementTasksAndDesires: (tasks: string, desires: string) => string;
    /** Одни желания: «Записала 2 желания, разложила по местам.» */
    readonly acknowledgementDesires: (desires: string) => string;
    /** С идеями, списком: «Записала 2 дела и 1 идею, разложила по местам.» (30.09.2026). */
    readonly acknowledgementWithIdeas: (list: string) => string;
    /** Одна идея и больше ничего — «Отличная идея — запомнила.» (её слова, 30.09.2026). */
    readonly ideaSingle: string;
    /**
     * Компактный итог разбора по её образцу (16.09.2026, п. 3): строка
     * сферы «Работа — 4» (иконку подставляет код), «На сегодня: …»,
     * «На завтра: …».
     */
    readonly sphereLine: (name: string, count: string) => string;
    /**
     * Шапки списков «на сегодня» и «на завтра»; сами дела идут ниже
     * строками `bullet` (макет заказчицы 16.09.2026, вариант 1: списком,
     * а не в строку).
     */
    readonly dueToday: string;
    readonly dueTomorrow: string;
    /** Одни чувства — одна фраза её словами, с 🤍; ни счёта, ни кнопок. */
    readonly feelingsOnly: string;
    /**
     * Одни чувства при лёгкой усталости — «батарейка на сегодня почти всё
     * 😮‍💨» и приглашение выгрузить; при сильной эмоции — «Вижу, сейчас
     * тяжело. Давай без лишнего…» без эмодзи (её примеры, 16.09.2026).
     * «Не нужно насильно превращать это в дело.»
     */
    readonly feelingsOnlyTired: string;
    readonly feelingsOnlyHeavy: string;
    /** Поблагодарила — 🤍 (её правило 16.09.2026). */
    readonly thanks: string;
    /**
     * «Ок», «понятно», «ага», 👍 — смайликом, без вопроса (решение Никиты
     * 28.09.2026, план docs/29). Только при `talk.live` = 1.
     */
    readonly ack: string;

    readonly actionsLead: string;
    /** §13.7: при «я на нуле» предлагается ровно одно дело. */
    readonly actionsLeadSingle: string;
    readonly bullet: (text: string) => string;

    /** §13.2: одна фраза о сохранённом, без перечисления. */
    readonly restSaved: string;
    /** Когда за пределами выдачи ничего не осталось. */
    readonly nothingHidden: string;

    /**
     * Единственный вопрос ответа на выгрузку — так кончается её образец
     * тона (16.09.2026): «…Оставить как есть или выбрать главное?».
     */
    readonly keepOrPick: string;
    readonly buttonKeep: string;
    readonly buttonPick: string;
    /** Нажали «Оставить как есть». */
    readonly keptAsIs: string;
    /** Нажали «Выбрать главное», а выбирать не из чего. */
    readonly nothingToPick: string;

    /**
     * Быстрое добавление (§13.3, задача 3.9).
     *
     * Одна строка и всё: ни выдачи действий, ни вопроса. Человек
     * вспомнил на ходу, и разговор ему сейчас не нужен. Строка называет
     * сферу и записанное дело (проджект, бой 21.09.2026): без них
     * «Поймала. Разберём, когда дойдём» читалось как «потом» и не
     * показывало, что записано.
     */
    readonly added: (topic: string, title: string) => string;
    /**
     * То же, когда у дела есть срок: «Записала в «Работа»: Созвониться с
     * Ириной Михайловной · завтра.» — «везде, где у задачи есть срок,
     * указывать дату» (правка заказчицы 29.09.2026).
     */
    readonly addedWithDate: (topic: string, title: string, date: string) => string;
    readonly buttonDoNow: string;
    readonly buttonShowAll: string;
    readonly buttonLater: string;
    /**
     * Ответ на «Оставить на потом» (§13.2: закрывает сессию **без
     * упреков**). Ни счёта накопившегося, ни вопроса — разговор
     * закончен, а не продолжен.
     */
    readonly laterAccepted: string;

    /** §17: разобрать не удалось, но текст сохранён. */
    readonly savedUnparsed: string;
    /** Правка припаркована — слова сохранены, применить не вышло (A4). */
    readonly patchParked: string;
    /**
     * Разбирать было нечего: человек поздоровался или наговорил только
     * заполнение паузы. Реплика короткая (§13.9) и не выдаёт разбор.
     */
    readonly nothingToParse: string;
    /**
     * То же, когда у человека уже открыт вопрос — опроса или уточнения
     * (прогон 17.09.2026, находка 19): утверждение без «?», чтобы не
     * ставить второй вопрос над первым. §13.9: один вопрос на обмен.
     */
    readonly nothingToParseQuiet: string;

    /**
     * Ответ на одно приветствие — сразу, без модели (ТЗ §7.1: «Приветствие
     * … короткий ответ, без обращения к тяжёлым моделям»; Никита,
     * 29.09.2026). Приветствие — по часам человека: днём не бывает
     * «Доброе утро». Ночью — просто «Привет»: «доброй ночи» говорят,
     * уходя. Ответ — приветствие и через пробел `greetingInvite`; когда
     * бот ждёт имени — приветствие и вопрос об имени.
     */
    readonly greetingMorning: string;
    readonly greetingDay: string;
    readonly greetingEvening: string;
    readonly greetingNight: string;
    readonly greetingInvite: string;
  };

  /**
   * Меню и карточка записи (§12.1, §12.2 ТЗ, задача 2.18).
   *
   * Пунктов меньше, чем в §12.1: показывать кнопку, за которой ничего
   * нет, хуже, чем не показывать её вовсе. «Проекты», «Настройки» и
   * «Подписка» появятся вместе со своими задачами.
   */
  readonly menu: {
    readonly title: string;
    readonly buttonVoice: string;
    readonly buttonText: string;
    readonly buttonAll: string;
    readonly buttonToday: string;
    readonly buttonHelp: string;
    readonly buttonDeleteData: string;
    /** Настройки (§11 и §12.1, задача 3.17): пока только напоминания. */
    readonly buttonSettings: string;
    /** Подписка (§14, задача 4.2): оплата и отмена продления. */
    readonly buttonSubscription: string;
    readonly buttonBack: string;
    /** Постраничность списков (задача 3.11). */
    readonly buttonPrevious: string;
    readonly buttonNext: string;
    readonly pageOf: (page: number, pages: number) => string;

    /**
     * Проекты (§12.1: «Список проектов, внутри контекст и ближайший
     * шаг»). Пункт меню появился 10.09.2026: разложение, ближайший шаг
     * и его закрытие работали с третьего этапа, а экрана, где человек
     * увидел бы свои цели, не было — только вопрос словами, если
     * догадаешься спросить.
     */
    readonly buttonProjects: string;
    /** Экран сфер с записями и карточками — вход к карточке любого дела. */
    readonly buttonTopics: string;
    readonly projectsTitle: string;
    readonly noProjects: string;

    readonly topicsTitle: string;
    readonly noTopics: string;
    readonly todayTitle: string;
    readonly todayEmpty: string;
    /** …и сколько дел открыто вообще — с кнопками к ним (находка 21). */
    readonly todayEmptyOpen: (count: string) => string;
    readonly help: string;
  };

  /** Карточка записи по §12.2: заголовок, тема, срок, статус, кнопки. */
  /**
   * Экран «Отметить сделанное» и вопрос «Какое дело закрыть?»
   * (заказчица, 20.11.2026): галочки вместо угадывания по словам.
   */
  readonly checklist: {
    /** Кнопка в меню и под списком «Мои дела». */
    readonly button: string;
    readonly title: string;
    /** Сколько отмечено сегодня — строкой под заголовком. */
    readonly doneToday: (count: string) => string;
    readonly empty: string;
    readonly buttonFinish: string;
    readonly finished: (count: string) => string;
    readonly finishedNone: string;
    /** Всплывающая подсказка после снятой галочки. */
    readonly unchecked: string;
    /** Галочку снять нельзя: дело с тех пор меняли ещё раз. */
    readonly uncheckRefused: string;
    readonly tasksCount: (count: number) => string;
    /** «сделала …», а дела бот не узнал: вопрос и кнопки дел. */
    readonly whichDone: (said: string) => string;
    readonly whichCancel: (said: string) => string;
    readonly buttonNone: string;
    readonly buttonAll: string;
    readonly noneChosen: string;
  };

  readonly card: {
    readonly topicLabel: string;
    readonly deadlineLabel: string;
    /**
     * Неточный срок — периодом, не числом (15.09.2026): неделя хранится
     * понедельником, и карточка называет неделю с него; месяц — по
     * имени, в предложном падеже («в октябре»).
     */
    readonly deadlineWeek: (mondayDate: string) => string;
    readonly deadlineMonth: (monthName: string) => string;
    readonly statusLabel: string;
    /** Регулярность — словами человека, а не нашим пересказом правила. */
    readonly recurrenceLabel: string;
    readonly statusName: (status: string) => string;
    readonly noDeadline: string;

    readonly buttonDone: string;
    readonly buttonSnooze: string;
    readonly buttonEdit: string;
    readonly buttonDelete: string;
    readonly buttonMove: string;

    /**
     * Реплик «сделано» и «убрано» у карточки нет: кнопка идёт тем же
     * путём, что голос и кнопка под напоминанием, и говорит теми же
     * словами резолвера (ревизия этапа 3, C2). Своё у неё только то,
     * чего у резолвера не бывает: «отложить» и нажатия впустую.
     */
    /** Отложено до дня с точным сроком (C1). */
    /** «Позже» (запрос №4): дата снята, дело не потеряно, вернётся само. */
    readonly deferred: string;
    readonly snoozedUntil: (date: string) => string;
    /** Отложено, а срок неточный: «около» — не число. */
    readonly snoozedApprox: (date: string) => string;
    /** Кнопка старой карточки на закрытом деле (C3): статус словами. */
    readonly closed: (status: string) => string;
    /** Второе «сделано» у регулярного за день (C2). */
    readonly doneToday: (title: string) => string;
    /** «Отложить» на уже отложенном. */
    readonly snoozedAlready: (date: string) => string;
    /**
     * Правка голосом, а не кнопками: §7 ТЗ строит её на речи, и учить
     * человека формам вместо разговора значит идти против продукта.
     *
     * **Была заглушкой до задачи 3.61.** Кнопка «Изменить» говорила «пока
     * меняю только статус и срок» — то есть обещала и не делала. Теперь
     * она просит написать новый текст дела и переписывает его, с кнопкой
     * отмены. Срок и статус так и остаются на своих кнопках рядом.
     */
    readonly editHint: string;
    /** Правка не легла: записи нет или текст тот же. */
    readonly editNotApplied: string;
    /**
     * Похожее уже есть (заказчица, 30.09.2026: «Отнести пальто в
     * химчистку» было, а «Нужна химчистка» легла ещё одним делом). Бот
     * записывает и сразу спрашивает; кнопки — новое, то же (новое
     * убирается), изменить прежнее (новое убирается, открывается старое).
     */
    readonly similarAsk: (title: string, sphere: string) => string;
    readonly buttonSimilarNew: string;
    readonly buttonSimilarSame: string;
    readonly buttonSimilarEdit: string;
    readonly similarKept: string;
    readonly similarEditOld: string;
    /**
     * Передумал переименовывать (Никита, 17.09.2026): кнопка под
     * подсказкой и ответ на неё. Без них назад дороги не было — только
     * ждать пятнадцать минут или писать заголовок.
     */
    readonly buttonKeepTitle: string;
    readonly editKept: string;
    /**
     * «Изменить время» (ТЗ проджекта 17.09.2026, шаг 5): кнопка под
     * ответом про дело с часом; подсказка просит час словами; непонятый
     * час — просьба повторить, ожидание остаётся; «Не менять» — выход.
     */
    readonly buttonRetime: string;
    /** «Изменить время»: вопрос с названием дела — видно, чей час меняется. */
    readonly retimeHintAbout: (title: string) => string;
    readonly retimeNotUnderstood: string;
    readonly buttonKeepTime: string;
    readonly retimeKept: string;
    /** Выбор сферы и три исхода переноса (§8.2: обновляются обе ветки). */
    readonly moveWhere: string;
    readonly moveNoTopics: string;
    readonly moved: (topic: string) => string;
    readonly moveAlready: (topic: string) => string;
    readonly moveNoTopic: string;
    readonly moveFailed: string;
    readonly gone: string;
  };

  /**
   * Правка существующей записи (§7.3 ТЗ, задачи 3.3–3.5).
   *
   * §7.3 требует двух вещей от применённого изменения: показать, что
   * именно изменилось, и дать кнопку отмены. Отсюда отдельная реплика
   * на каждый вид изменения — «поправила» без «что» человек проверить
   * не может, а непроверяемое обещание доверия не создаёт.
   */
  readonly resolver: {
    /** Дата — «25.09» или с часом «25.09, 15:00» (шаг 5 ТЗ проджекта 17.09.2026). */
    readonly movedDeadline: (title: string, date: string) => string;
    /** Изменился только час: «Напомню про «…» 25.09 в 10:30.» */
    readonly retimed: (title: string, date: string, time: string) => string;
    /** §7.4: подробность дописана, само дело не тронуто. */
    readonly noted: (title: string) => string;
    /**
     * Дополнение там, где человек говорил о замене (задача 3.28).
     *
     * Он сказал «нет, няня пусть приходит в 9 30», модель разобрала это
     * дополнением и нового заголовка не дала. Сказать «добавила
     * подробность» и промолчать про заголовок — значит соврать: в
     * заголовке осталось прежнее время. Реплика называет и то, что
     * записано, и то, что осталось как было.
     */
    readonly notedTitleKept: (title: string) => string;
    readonly rewrote: (title: string) => string;
    readonly completed: (title: string) => string;
    /**
     * Регулярное дело: отметили и перенесли срок (задача 3.8а).
     *
     * Отдельная реплика, потому что событие другое. «Отметила
     * сделанным» про дело, которое осталось в списке, звучит как ошибка
     * бота, а не как перенос.
     */
    readonly completedRecurring: (title: string, date: string) => string;
    /** Правило выставлено словами человека (задача 3.8б). */
    readonly ruleSet: (title: string, howOften: string) => string;
    /** Правило снято: напоминать перестанем, запись остаётся. */
    readonly ruleDropped: (title: string) => string;
    readonly cancelled: (title: string) => string;

    readonly buttonUndo: string;
    /** Поправить сам заголовок — там же, где отмена (задача 3.28). */
    readonly buttonEditTitle: string;
    /**
     * Сценарий 8 §2: закрыв запись, бот спрашивает, продолжаем или на
     * сегодня достаточно. Один раз на выгрузку, а не на каждое закрытое
     * дело: §13.9 не даёт двух вопросов в реплике, а три закрытых дела
     * подряд дали бы три вопроса.
     */
    readonly goOn: string;
    readonly buttonGoOn: string;
    readonly buttonEnough: string;
    /** Запись уже в этом состоянии — менять нечего (ревизия этапа 3, A3). */
    readonly unchanged: string;
    /**
     * Сказано «это», а только что тронутых записей не одна (живой прогон
     * Никиты 23.09.2026, «Удали это дело»).
     */
    readonly whichRecord: string;
    /**
     * Час назван, но у него два чтения — утро и вечер, — а опереться не
     * на что (живой прогон Никиты 23.09.2026: «на пол 12» у дела без
     * часа). Не угадываем и не молчим «менять нечего»: называем оба.
     */
    readonly timeUnclear: (morning: string, evening: string) => string;
    /**
     * Час нового дела — утро или вечер (вариант Б, решение Никиты
     * 24.09.2026): «Забрать ребёнка в 7» спрашивается сразу при записи, а
     * не остаётся молча без часа.
     */
    readonly newTimeUnclear: (title: string, morning: string, evening: string) => string;
    /**
     * Встречный вопрос на «утро или вечер» (docs/28, 28.09.2026): «В 7
     * чего?» — бот объясняет свой вопрос другими словами и ждёт ответа.
     */
    readonly timeAskedAgain: (title: string, morning: string, evening: string) => string;
    /** То же у переноса («11:30 или 23:30?»): названия в вопросе нет. */
    readonly timeAskedAgainMove: (morning: string, evening: string) => string;
    /** Встречный вопрос на «Какое дело?»: объяснить и подсказать, как ответить. */
    readonly whichAskedAgain: string;
    /** «Не знаю», «потом» на вопрос бота: ничего не меняет, вопрос снят. */
    readonly leftAsIs: string;
    /** Сказан сдвиг («на час позже»), а у дела нет часа (23.09.2026). */
    readonly noTimeToShift: string;
    /** Срок отвергнут — в прошлом или не существует (A3). */
    readonly deadlineRefused: string;
    /** Правило не легло: не на что опереться (A3). */
    readonly rememberFailed: string;
    /** Применение сорвалось (отказ базы) — вопрос остался открыт (B1). */
    readonly applyFailed: string;
    readonly undone: string;
    /** Повторное нажатие: кнопка живёт в чате вечно. */
    readonly alreadyUndone: string;
    readonly undoGone: string;
    /**
     * Отмена словами (21.09.2026): «отмени последнее», «верни как было».
     * С названием записи — человек не видит, что именно вернулось, иначе.
     */
    readonly undoneOf: (title: string) => string;
    readonly nothingToUndo: string;
    readonly undoIsRecords: string;
    /** После этой правки то же поле меняли ещё раз (ревизия этапа 3, A1). */
    readonly undoOvertaken: string;

    /**
     * Один вопрос, две кнопки, с заголовком найденной записи (§7.3).
     *
     * Заголовок обязателен: «это про прошлое или новое?» без названия
     * заставляет человека вспоминать, о чём вообще речь.
     */
    readonly question: (title: string) => string;
    readonly buttonAttach: string;
    readonly buttonSeparate: string;
    readonly separated: string;
    /**
     * Тот же вопрос §7.3, когда сказан приказ о переносе (живой прогон
     * Никиты 23.09.2026). «Или отдельная история?» у приказа не бывает:
     * неизвестно только, какое дело переносить, — про это и вопрос.
     */
    readonly questionMove: (title: string) => string;
    readonly buttonMove: string;
    readonly buttonNotThis: string;
    /** «Нет, другое»: приказ записью не становится, слова — в черновик. */
    readonly notMoved: string;
    /**
     * В ответе на вопрос были слова сверх ответа — сохранены черновиком
     * (§9.1, задача 3.44). Одна строка после подтверждения правки.
     */
    readonly leftoverSaved: string;
    /**
     * Бот заметил повторяемость и предлагает запомнить (задача 3.8в).
     *
     * **Даты обязательны.** Без перечисления предложение читается как
     * гадание бота, и человек справедливо не доверяет. «Ты писала об
     * этом 5, 12 и 19 августа» — это основание, которое можно проверить.
     */
    readonly noticed: (title: string, dates: string, howOften: string) => string;
    readonly buttonRemember: string;
    readonly buttonNoNeed: string;
    readonly rememberedIt: string;
    readonly notRemembered: string;
    /** Вопрос уже снят — ответом, новой выгрузкой или временем. */
    readonly questionStale: string;
    /**
     * Ответ голосом был, но прочитать его не вышло (§7.3, задача 3.6).
     *
     * Переспрашивать нельзя — продукт не имеет права превращаться в
     * допрос, — а угадывать тем более. Значит надо честно сказать, что
     * ничего не изменилось, и дать путь дальше.
     */
    readonly answerUnclear: string;
    /**
     * Распоряжение о записи, цель которого не нашлась (задача 3.67).
     *
     * «Перенеси дело с собакой на вторник» при трёх делах про собаку.
     * Прежде такое распоряжение уходило в разбор и становилось **делом**
     * с этим же текстом. Теперь оно сохраняется как есть (§16) и человеку
     * говорится честно, что цель не найдена.
     */
    readonly targetNotFound: string;
    /**
     * Сказано как о сделанном или отменённом, а такой записи нет (прогон
     * 15.09.2026, находка 5): не заводить дело, сказать прямо, слова
     * сохранить.
     */
    readonly nothingToClose: string;
  };
  /**
   * Ответ на вопрос по бэклогу (§13.4 ТЗ, задача 3.10).
   *
   * Бот отвечает тем, что уже знает, и **ничего не создаёт**. Человек
   * спросил, а получил три новых дела — это не ответ, а встречное
   * требование.
   */
  readonly backlog: {
    readonly today: string;
    readonly about: string;
    /**
     * Вопрос обо всём сразу — «покажи все мои задачи» (заказчица,
     * 16.09.2026): список открытых дел; при пустом бэклоге — «пусто», а не
     * «ничего не записано» про несуществующий предмет.
     */
    readonly all: string;
    readonly allEmpty: string;
    /**
     * Под списком всех дел (макет заказчицы 16.09.2026, вариант 2):
     * предложение и кнопка «Добавить ещё» — та же подсказка, что у
     * «Написать» в меню.
     */
    readonly allOffer: string;
    readonly buttonAddMore: string;
    /**
     * «Мои дела» — полный список (ТЗ проджекта 17.09.2026, 2.4). Слова
     * — их, из примеров ТЗ. Счёт дел — со склонением: «9 дел», «21 дело».
     */
    readonly tasksCount: (count: number) => string;
    readonly openCount: (count: number) => string;
    readonly myTasksHeader: (count: string) => string;
    readonly myTasksFooter: string;
    /** 16–30 дел: вступление про объём; `parts` — «двух» / «трёх». */
    readonly myTasksParts: (count: string, parts: string) => string;
    /** Больше 30: сводка по сферам и страницы. */
    readonly myTasksMany: (count: string) => string;
    readonly myTasksPaged: string;
    readonly sphereCount: (name: string, count: number) => string;
    readonly laterName: string;
    readonly dueToday: string;
    readonly buttonShowMore: string;
    readonly buttonBack: string;
    readonly line: (text: string) => string;
    /** «Что на завтра / выходных / неделе» (ревизия этапа 3, F2). */
    readonly period: (label: string) => string;
    readonly periodEmpty: (label: string) => string;
    readonly labelTomorrow: string;
    readonly labelWeekend: string;
    readonly labelWeek: string;
    /**
     * Отрезки, добавленные 21.09.2026: после «На …» — в винительном
     * падеже. Дни недели и месяцы — по индексу `Date#getDay` и номеру
     * месяца (с единицы); «следующий …» — со своим родом.
     */
    readonly labelAfterTomorrow: string;
    readonly labelNextWeek: string;
    readonly labelMonth: string;
    readonly labelDays: (count: number) => string;
    readonly labelWeekdays: readonly [string, string, string, string, string, string, string];
    readonly labelNextWeekdays: readonly [string, string, string, string, string, string, string];
    readonly labelMonths: readonly string[];
    /**
     * Списки по признаку (21.09.2026): шапка со списком и шапка пустого
     * списка — пустой список тоже ответ. «Сделано за …» берёт подпись
     * отрезка; «сегодня» и «вчера» — свои.
     */
    readonly overdue: string;
    readonly overdueEmpty: string;
    readonly later: string;
    readonly laterEmpty: string;
    readonly undated: string;
    readonly undatedEmpty: string;
    readonly recentToday: string;
    readonly recentTodayEmpty: string;
    readonly recentLast: string;
    readonly recentLastEmpty: string;
    readonly done: (label: string) => string;
    readonly doneEmpty: (label: string) => string;
    readonly labelToday: string;
    readonly labelYesterday: string;
    readonly desires: string;
    readonly desiresEmpty: string;
    readonly ideas: string;
    readonly ideasEmpty: string;
    readonly goals: string;
    readonly goalsEmpty: string;
    readonly byTopic: (name: string) => string;
    readonly byTopicEmpty: (name: string) => string;
    /** «Сколько у меня дел»: `open` уже со склонением. */
    readonly count: (open: string, today: number, overdue: number, later: number) => string;
    readonly countEmpty: string;
    /** Спросили про закрытое, убранное или ушедшее в фон дело (F1). */
    readonly aboutClosed: string;
    readonly closedLine: (text: string, state: string) => string;
    readonly inBackground: string;
    /** Список длиннее предела: хвост одной строкой (ревизия этапа 3, E12). */
    readonly more: (rest: number) => string;
    /** Ничего похожего не нашлось. Не повод предлагать завести. */
    readonly nothing: string;
    /**
     * «На когда» без названного дела, а о каком шла речь — не понять
     * (проверка Никиты 25.09.2026): переспрос, а не «ничего не записано».
     */
    readonly whichItem: string;
    /**
     * Посмотреть не вышло: вектор вопроса не посчитался.
     *
     * Отдельная реплика, а не «ничего не записано»: разница для человека
     * решающая. Отсутствие он примет за факт и не переспросит, а про наш
     * сбой переспросит — и запись найдётся.
     */
    readonly unavailable: string;
  };

  /**
   * Большая составная цель (§5, §13.2, задачи 3.12 и 3.13).
   *
   * §21 п.6: через неделю «что там с днём рождения» — бот показывает,
   * что уже решено, что осталось и следующий шаг, **не переспрашивая
   * известное**. Переспросить здесь — значит показать, что бот не помнит,
   * а весь третий этап про то, что помнит.
   */
  readonly project: {
    readonly header: (title: string) => string;
    readonly doneHeader: string;
    readonly remainingHeader: string;
    readonly nextStep: (text: string) => string;
    readonly line: (text: string) => string;
    /** Шагов пока нет и разложить не вышло. */
    readonly noSteps: string;
    /**
     * Пока модель раскладывает цель, открытую из меню (заказчица,
     * 30.09.2026) — её же голосом, как «Минуточку, слушаю запись…».
     */
    readonly decomposing: string;
    /** Все шаги закрыты. */
    readonly finished: string;
    readonly buttonStepDone: string;
    readonly stepDone: (next: string) => string;
    readonly allStepsDone: string;
  };

  /**
   * Закреплённая сводка темы (§8.2 ТЗ, задача 2.16).
   *
   * Одно сообщение на ветку, обновляется редактированием. Вопросов в нём
   * нет вовсе: сводка — это список, а не разговор.
   */
  readonly summary: {
    readonly header: (topic: string) => string;
    readonly line: (text: string) => string;
    readonly lineWithDate: (text: string, date: string) => string;
    readonly empty: string;
    /** Сколько записей не показано: сводка не растёт бесконечно. */
    readonly more: (count: number) => string;
    /** Кнопка открывает полный список без ограничения сводки. */
    readonly buttonAll: string;
  };

  /**
   * Напоминания планировщика (§11 ТЗ, задачи 3.15–3.17).
   *
   * **Тон здесь важнее, чем где-либо.** Эти реплики приходят без спроса:
   * человек их не вызывал и не готов к ним. §13.6 запрещает подавать
   * просроченное как провал и считать пропущенные дни — поэтому в словаре
   * нет ни одной формулировки, куда можно подставить число несделанного.
   * Это не самоограничение, а отсутствие возможности: чего нет в словаре,
   * то не появится в реплике.
   */
  /**
   * Настройки (§11 ТЗ, задача 3.17).
   *
   * **Экран урезан до двух выключателей, и это не халтура.** §12.1 обещает
   * в настройках ещё темы, время напоминаний, пояс и подписку — они
   * приходят на четвёртом этапе. Но §11 требует, чтобы выключатель
   * напоминаний и режим тишины у человека были, а настройка, до которой
   * нельзя дотянуться, настройкой не является.
   */
  readonly settings: {
    readonly title: string;
    readonly remindersOn: string;
    readonly remindersOff: string;
    readonly quietOn: (from: string, to: string) => string;
    readonly quietOff: string;
    /** Что переключится по нажатию — на кнопке всегда действие. */
    readonly buttonRemindersOff: string;
    readonly buttonRemindersOn: string;
    readonly buttonQuietOff: string;
    readonly buttonQuietOn: string;

    /**
     * Остальные четыре величины §12.1: времена, пояс, сферы и имя.
     *
     * Экран открылся раньше своего этапа с двумя выключателями §11, а
     * времена, пояс и темы были отложены «четвёртому этапу» — и остались
     * там без владельца. Человек, выбравший на опросе 08:00, не мог
     * изменить это ничем: ни кнопкой, ни словами. Хуже с поясом: он
     * ломает все сроки разом, а переезд или ошибка на опросе исправлялись
     * только через разработчика.
     */
    readonly morningAt: (time: string) => string;
    readonly eveningAt: (time: string) => string;
    readonly eveningNever: string;
    readonly cityIs: (city: string) => string;
    readonly nameIs: (name: string) => string;
    readonly nameNone: string;
    readonly topicsAre: (list: string) => string;

    readonly buttonMorning: string;
    readonly buttonEvening: string;
    readonly buttonCity: string;
    readonly buttonName: string;

    readonly askMorning: string;
    readonly askEvening: string;
    readonly askCity: string;
    readonly askName: string;

    /** Что стало после правки: человек должен видеть новое значение. */
    readonly savedMorning: (time: string) => string;
    readonly savedEvening: (time: string) => string;
    readonly savedEveningOff: string;
    readonly savedCity: (city: string) => string;
    readonly savedName: (name: string) => string;

    /**
     * Последнюю сферу убрать нельзя.
     *
     * Классификация без списка не работает, и человек без тем получил бы
     * записи в никуда. Отказ говорит причину, а не «нельзя».
     */
  };

  /**
   * Возвращение после паузы (§13.6 ТЗ).
   *
   * Бот встречает мягче обычного и даёт выбор, вместо того чтобы
   * вываливать накопившееся. «Начать с чистого листа» ничего не удаляет —
   * записи уходят в фон и остаются в бэклоге.
   */
  /**
   * Подписи к бренд-карточкам (ТЗ по визуалам, проджект 18.09.2026).
   *
   * Слова — их, дословно: картинки редкие, и текст под ними утверждён
   * вместе с картинками. Ключевая информация остаётся текстом рядом.
   */
  readonly cards: {
    // 01 (картинка приветствия) идёт без подписи, первой на экране согласия
    // (правка заказчицы 30.09.2026); её прежняя подпись — в `onboarding.finished`.
    /** 02 — первое утро; дальше без картинки. */
    readonly morning: string;
    /** 03 — ответ на «что у меня на неделе». */
    readonly week: string;
    /** 06 — человек сам закрыл день: «на сегодня всё», «хватит». */
    readonly evening: string;
    /** 05 — «покажи всё» при 15+ делах; `count` уже со склонением. */
    readonly all: (count: string) => string;
    readonly buttonMyTasks: string;
    /** 04 — первое напоминание в указанный час; дальше без картинки. */
    readonly reminder: string;
  };

  readonly returning: {
    readonly greeting: string;
    readonly buttonContinue: string;
    readonly buttonFresh: string;
    /** Сколько записей ушло в фон — числом, без перечисления. */
    readonly moved: (count: number) => string;
    readonly nothingToMove: string;
  };

  /**
   * Разбор вчерашнего (запрос на изменение №4, решение заказчицы
   * 13.09.2026). Без счётчика: §13 запрещает считать пропущенное. Номера
   * в строках — не счёт, а адрес для кнопок.
   */
  readonly review: {
    /** Всё из вчерашнего дня. */
    readonly headerYesterday: string;
    /** Есть и более давнее — «вчера» было бы неправдой. */
    readonly headerEarlier: string;
    readonly line: (n: number, text: string) => string;
    readonly buttonToday: (n: number) => string;
    readonly buttonLater: (n: number) => string;
    readonly buttonDrop: (n: number) => string;
    /** Одно из «Позже», когда утром дел мало: необязательное. */
    readonly offer: (text: string) => string;
  };

  readonly reminders: {
    /**
     * Приветствие утром (ТЗ проджекта 17.09.2026, 2.9): одна короткая
     * человеческая строка, после неё сразу полезная часть. Три варианта
     * — по кругу день за днём, а не одно и то же дословно и не на выбор
     * модели. `morningHello` — само приветствие, `morningIntro` — переход
     * к сути того же номера: обычное утро складывается из них парой,
     * лёгкий и пустой день — из одного приветствия.
     */
    readonly morningHello: { readonly one: string; readonly two: string; readonly three: string };
    readonly morningIntro: { readonly one: string; readonly two: string; readonly three: string };
    /** Лёгкий день — дел меньше трёх. */
    readonly morningLight: string;
    /** На сегодня ничего — и куда скидывать, если появится. */
    readonly morningEmpty: string;
    readonly morningEmptyInvite: string;
    /**
     * Приглашение оплатить вместо «наговори» (ревизия четвёртого этапа).
     *
     * Утреннее и вечернее напоминания каждый день приглашали выгружать
     * того, кому бот в ответ откажет: «наговори, разложу» — а на
     * наговорённое приходит «пробные разборы закончились». Приглашение,
     * которое бот сам не исполнит, хуже молчания: оно повторяется
     * ежедневно.
     */
    readonly needsPay: string;
    readonly line: (text: string) => string;

    /** Вечер: закрытое числом — только если закрыто хоть что-то. */
    readonly eveningClosed: (count: number) => string;
    /** Приветствие вечером — тоже по кругу (2.9). */
    readonly eveningHello: { readonly one: string; readonly two: string; readonly three: string };
    /** Всё закрыто — точка завершения, без приглашения. */
    readonly eveningAllDone: string;
    /** Что-то осталось: шапка списка и что с этим можно сделать. */
    readonly eveningLeft: string;
    /**
     * Не вошедшее в вечерний список — числом и куда смотреть (проверка
     * Никиты 26.09.2026, 21:00): дело не должно пропадать молча.
     */
    readonly eveningMore: (count: number) => string;
    readonly eveningLeftHint: string;
    /** «Остальное я помню» — фирменная формула ВЫДОХа (2.9). */
    readonly remembered: string;

    /** Накануне вечером о завтрашнем сроке. */
    /**
     * Мягкий возврат «на неделе» / «в месяце» (решение заказчицы
     * 15.09.2026): один раз, без кнопок, без слова «срок».
     */
    readonly periodWeek: (text: string) => string;
    readonly periodMonth: (text: string) => string;
    readonly deadlineTomorrow: (text: string) => string;
    /** Утром в день срока. */
    readonly deadlineToday: (text: string) => string;
    /**
     * В указанный час (ТЗ проджекта 17.09.2026, шаг 5): за упреждение до
     * часа — «Через 30 минут, в 13:00: …», при нулевом упреждении —
     * «Сейчас, в 13:00: …».
     */
    readonly deadlineHourSoon: (minutes: string, time: string, text: string) => string;
    readonly deadlineHourNow: (time: string, text: string) => string;
    readonly buttonDone: string;
    readonly buttonPostpone: string;
    /**
     * «Все напоминания» (ТЗ проджекта 17.09.2026, шаг 5): дела с датой,
     * ближайшие первыми; строка — «— 25.09, 15:00 · Сходить к стоматологу».
     */
    readonly buttonAll: string;
    readonly listTitle: string;
    readonly listEmpty: string;
    readonly listLine: (when: string, title: string) => string;
    readonly done: string;
    /** «Перенесла «Оплатить квитанцию» на завтра.» — с названием дела (находка 22). */
    readonly postponed: (title: string, when: string) => string;

    /** Один вопрос про застрявший проект (§11, задача 3.13). */
    readonly projectStuck: (title: string, step: string) => string;
    /** То же для проекта без шагов: приглашение начать (ревизия этапа 3, G1). */
    readonly projectStuckNoStep: (title: string) => string;
    readonly buttonProjectTake: string;
    readonly buttonProjectLater: string;
    readonly projectTaken: string;
    readonly projectLater: string;

    /**
     * «Напомнишь?» сразу после разговора о деле (живая проверка Никиты
     * 24.09.2026): когда напомню — по плану планировщика, словами кода.
     * `when` — «сегодня в 21:00 и завтра в 08:00».
     */
    readonly remindWill: (title: string, when: string) => string;
    /** Срок днём, без часа: к «когда напомню» — как попросить свой час. */
    readonly remindAddHour: string;
    readonly remindNoDeadline: (title: string) => string;
    /** Срок прошёл или дело не напоминается — впереди напоминаний нет. */
    readonly remindNothingAhead: (title: string) => string;
    readonly remindOff: string;
  };

  /**
   * Онбординг (§12.2 ТЗ, задача 2.13).
   *
   * Идёт после первой выгрузки, не до неё, и весь состоит из кнопок:
   * свободный ответ пришёл бы обычным сообщением и попал в буфер
   * выгрузки, то есть либо потерялась бы мысль, либо именем стало бы
   * «надо купить продукты».
   *
   * В каждой реплике ровно один вопрос — §13.9.
   */
  readonly onboarding: {
    /** Рамка перед первым вопросом опроса: см. onboarding.service.ts. */
    readonly opening: string;
    readonly nameConfirm: (name: string) => string;
    readonly buttonNameYes: string;
    readonly buttonNameLater: string;
    /**
     * «Напишу своё» (задача 3.61, пункт 2 заказчика).
     *
     * Telegram даёт имя из профиля — «Никита AI - web digital», — а человек
     * хочет «Леночка». Кнопки «да» и «поправлю потом» такого не дают.
     */
    readonly buttonNameOwn: string;
    /**
     * Вопрос про имя, когда имя из профиля в него не годится — пусто,
     * точка, одни знаки (правка заказчика 04.09.2026).
     *
     * Раньше такого человека не спрашивали вовсе: показывать ему
     * «Называть тебя .?» значило показать сбой. Спрашиваем прямо, не
     * поминая его непригодное имя.
     */
    readonly nameUnknown: string;
    /** Отказ там, где подтверждать нечего: «поправлю потом» — не про это. */
    readonly buttonNameSkip: string;
    readonly nameAsk: string;
    readonly nameSaved: (name: string) => string;
    readonly nameNotUnderstood: string;

    readonly timezoneMoscow: string;
    readonly buttonTimezoneMoscow: string;
    readonly buttonTimezoneOther: string;
    readonly timezoneChoose: string;
    /**
     * Город словами (задача 3.70, замечание проджекта).
     *
     * Кнопок одиннадцать, и это не города, а все часовые пояса России.
     * Человек искал свой город и не нашёл — теперь может написать.
     */
    readonly buttonCityOwn: string;
    readonly cityAsk: string;
    /**
     * Какое время выбрано — человеку видно.
     *
     * Справочник городов неполон намеренно и может устареть: пояса в
     * России меняли не раз. Человек должен увидеть выбор, чтобы поймать
     * промах, а не обнаружить его через неделю по сдвинутым срокам.
     */
    readonly citySaved: (city: string, zone: string) => string;
    readonly cityNotFound: string;

    readonly morning: string;
    readonly evening: string;
    readonly buttonEveningOff: string;
    /**
     * «Другое время» (задача 3.61, пункт 4 заказчика).
     *
     * Кнопок четыре круглых часа, а человек может хотеть 7:30.
     */
    readonly buttonTimeOwn: string;
    readonly timeAsk: string;
    readonly morningSaved: (time: string) => string;
    readonly eveningSaved: (time: string) => string;
    readonly timeNotUnderstood: string;

    /**
     * Опрос закончен — после вечера. Шаг «какие сферы важны» и
     * предложение добавить сферу ушли 14.09.2026 (правка заказчицы,
     * п. 1.1): сферы бот заводит сам по содержанию.
     */
    readonly finished: string;
  };

  /**
   * Острый кризис (§13.7, задача 2.12).
   *
   * Единственный текст, который модель не видит вовсе: она о нём не
   * знает, не генерирует его и не переписывает. Формулировка
   * согласуется с заказчиком отдельно — §13.7 говорит это прямо.
   */
  readonly safety: {
    readonly crisis: string;
  };

  readonly limits: {
    readonly tooManyDumps: string;
    /** Пробный период кончился (§14, задача 4.3). */
    readonly trialOver: string;
  };

  /**
   * Подписка и оплата (§14, задача 4.2).
   *
   * Тексты про деньги — самое чувствительное место в боте: человек
   * читает их, уже держа палец над кнопкой. Поэтому здесь нет ни
   * одного восклицательного знака, ни одного «всего лишь» и ни одного
   * обещания, которого рельс не выполнит.
   */
  readonly billing: {
    /** Заголовок выбора тарифа. */
    readonly choose: string;
    /** Пробный период кончился — приглашение оплатить. */
    readonly trialOverWithOffer: string;
    /**
     * Оплаченный период кончился (ревизия четвёртого этапа).
     *
     * Отдельно от «пробные разборы закончились»: человек, который платил,
     * не касался пробного периода, и та реплика читалась им как «бот
     * забыл мою оплату».
     */
    readonly paidOver: string;
    /** Продление не прошло, период кончился: карта или деньги. */
    readonly renewalOver: string;
    /** Подписка есть: до какого числа оплачено. */
    readonly active: (until: string) => string;
    /** Подписка есть, но продление отключено. */
    readonly activeNoRenew: (until: string) => string;
    /** Кнопка тарифа: «Месяц — 399 ₽» или «Месяц — 150 ⭐». */
    readonly planButton: (plan: string, price: string) => string;
    readonly monthly: string;
    readonly yearly: string;
    /** Кнопка оплаты рублями и звёздами. */
    readonly payByCard: string;
    readonly payByStars: string;
    /** Кнопка-ссылка на страницу оплаты. */
    readonly buttonPay: string;
    readonly buttonCancel: string;
    readonly buttonBack: string;
    /**
     * Ссылка на оплату отправлена, и рядом — оговорка про продление.
     *
     * Функцией, а не двумя строками: оговорка обязана уехать в том же
     * сообщении, что и кнопка. Отдельной репликой её прочитают уже после
     * оплаты, а тогда она бесполезна.
     */
    readonly linkSent: (note: string) => string;
    /**
     * Экран согласия на автосписания перед оплатой тарифа (§14, оферта
     * п. 2.3 и 7.2; требование Робокассы к форме оплаты).
     *
     * Сумма, периодичность и дата первого списания — до оплаты, а не
     * после: человек, узнавший о списании из банка, перестаёт доверять
     * продукту. Отдельно сказано, что без отметки платёж разовый: отметка
     * не проставлена заранее, и это должно быть понятно, а не выглядеть
     * забытой галочкой.
     */
    readonly consentScreen: (price: string, firstCharge: string, period: string) => string;
    /** Строка согласия в тексте экрана: пустой квадрат и отмеченный. */
    readonly consentOff: string;
    readonly consentOn: string;
    /** Кнопка-переключатель согласия: короче строки, чтобы уместиться. */
    readonly buttonConsentOff: string;
    readonly buttonConsentOn: string;
    /** Кнопка-ссылка на оферту. */
    readonly buttonOffer: string;
    /**
     * Иностранная карта (оферта п. 7.10). Платёжная система не проводит
     * автосписания по картам иностранных банков; сказать об этом надо до
     * оплаты и только на экране карты — у звёзд карты нет.
     */
    readonly foreignCardNote: string;
    /** Оплата прошла. */
    readonly paid: (until: string) => string;
    /** Продление отключено, доступ до конца оплаченного. */
    readonly renewalStopped: (until: string) => string;
    /** Отменять нечего. */
    readonly nothingToCancel: string;
    /** Цена не задана — продавать нечего. */
    readonly noPrice: string;
    /** Оговорка про автопродление там, где его нет. */
    readonly oneTimeNote: string;
    /** Оговорка про автопродление там, где оно есть. */
    readonly renewNote: string;
    /** Не удалось выставить счёт. */
    readonly checkoutFailed: string;
    /** Второе нажатие «Заплатить» на уже оплаченном счёте (п. 2.5). */
    readonly invoiceAlreadyPaid: string;
    /** Звёздная подписка уже продлевается: вторую не продаём. */
    readonly starsAlreadyRenew: string;
    /** Счёт чужой или устарел: отказ до списания. */
    readonly invoiceOutdated: string;
    /** Ответ на /paysupport — требование правил Telegram. */
    readonly paySupport: string;
    /** Ответ на /terms — требование правил Telegram. */
    readonly terms: string;
    /** Продление не прошло: денег не хватило, доступ ещё есть. */
    readonly renewalFailed: (until: string) => string;
    /**
     * За несколько дней до автосписания (оферта п. 7.4.1): сумма и дата.
     * Под сообщением — кнопка «Отключить продление».
     */
    readonly renewalAhead: (price: string, chargeDay: string, period: string) => string;
    /** Новая цена для действующих подписок (п. 7.8.2): прежняя, новая, с какого дня. */
    readonly priceChange: (
      oldPrice: string,
      newPrice: string,
      fromDay: string,
      period: string,
    ) => string;

    // ── Промокоды (§14, задача 4.4) ───────────────────────────────────
    /** Кнопка «у меня есть промокод». */
    readonly buttonPromo: string;
    /** Просьба прислать код словами. */
    readonly promoAsk: string;
    /** Код подошёл: цена по нему и обычная. */
    readonly promoApplied: (plan: string, price: string, full: string) => string;
    /** Кнопка оплаты по коду. */
    readonly promoButton: (plan: string, price: string) => string;
    /** Код не подошёл — по причинам, которые человек может исправить. */
    readonly promoUnknown: string;
    readonly promoExpired: string;
    readonly promoSpent: string;
    /** Уже платил: скидка на первый период. */
    readonly promoNotFirst: string;
  };

  readonly privacy: {
    /**
     * 24 месяца тишины: предупреждение перед удалением (решение заказчицы
     * 12.09.2026, ответ 15). Одно сообщение, без вопроса; путь остаться —
     * любое сообщение, путь забрать данные — /export_my_data.
     */
    readonly inactivityWarning: string;
    readonly deleteFirstStep: string;
    readonly deleteSecondStep: string;
    readonly deleteConfirmButton: string;
    readonly deleteFinalButton: string;
    readonly deleteCancelButton: string;
    readonly deleteDone: string;
    /**
     * Данные удалены, но подписку отменить не удалось (§16 и §14).
     *
     * Отдельная реплика, потому что случай отдельный: право на удаление
     * бесспорно, а списания продолжатся. Молчание здесь означало бы, что
     * человек узнает о них из своего счёта.
     */
    readonly deleteDoneSubscriptionLeft: string;
    readonly deleteCancelled: string;
    readonly nothingToDelete: string;
    readonly nothingToExport: string;
    readonly exportReady: string;
  };

  /**
   * Сбои, о которых человек обязан узнать (§17 ТЗ).
   *
   * Три случая, а не один: сказать «попробуй ещё раз» там, где выгрузка
   * уже стоит в очереди на повтор, — это позвать человека сделать
   * работу дважды и заплатить дважды.
   */
  readonly errors: {
    /** Разбор сорвался окончательно, повтора не будет. */
    readonly generic: string;
    /** Сорвался, но выгрузка вернулась в очередь: §17 требует сказать о задержке. */
    readonly delayed: string;
    /** Расшифровка не удалась: §17 требует предложить прислать текстом. */
    readonly speechFailed: string;
  };
}
