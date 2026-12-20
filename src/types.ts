/** Вид календаря: личный или рабочий. */
export type CalKind = "personal" | "work";
export const CAL_KINDS: CalKind[] = ["personal", "work"];
export const isCalKind = (v: unknown): v is CalKind => v === "personal" || v === "work";

export interface Item {
  id: number;
  chatId: number;
  type: string; // event | task | idea | shopping
  title: string;
  start: number | null; // мс UTC
  allDay: boolean;
  durationMin: number | null;
  travelMin: number | null;
  recurrence: string; // "" | daily | weekdays | weekly | nth:Д:Н
  status: string; // active | done | deleted
  source?: string; // bot | google | yandex | icloud — где запись появилась
  cal?: CalKind; // личное или рабочее (по умолчанию личное)
  gCal?: CalKind | null; // в каком календаре Google лежит связанное событие
  yCal?: CalKind | null; // в каком Яндекс Календаре лежит связанное событие
  gId?: string | null; // id события в Google Календаре
  gState?: string | null; // "push" — изменение ещё не отправлено в Google
  yId?: string | null; // id события в Яндекс Календаре (UID или "UID|время" для экземпляра серии)
  yHref?: string | null; // адрес файла события на CalDAV-сервере
  yState?: string | null; // "push" — изменение ещё не отправлено в Яндекс
  iId?: string | null; // то же для календаря iPhone (iCloud)
  iHref?: string | null;
  iState?: string | null;
  iCal?: CalKind | null;
}

export interface Reminder {
  id: number;
  itemId: number;
  chatId: number;
  occAt: number; // мс UTC: к какому повтору записи относится
  fireAt: number; // мс UTC
  kind: string; // prep | leave | start | nag
  attempt: number;
}

export type NewReminder = Omit<Reminder, "id">;

export interface DueReminder extends Reminder {
  item: Item;
  tz: number;
}

export interface UserRow {
  chatId: number;
  firstName: string;
  tz: number; // минуты от UTC
  digestMin: number;
  google: boolean; // подключён Google Календарь
  yandex: boolean; // подключён Яндекс Календарь
  icloud: boolean; // подключён календарь iPhone (iCloud)
}

/** Календарь по CalDAV (Яндекс или iCloud): логин и пароль приложения. */
export interface YandexAccount {
  chatId: number;
  kind: CalKind;
  login: string;
  password: string; // пароль приложения, зашифрован
  calUrl: string; // адрес календаря на CalDAV-сервере
  calName: string;
  lastSync: number; // мс UTC
}

export interface GoogleAccount {
  chatId: number;
  kind: CalKind;
  email: string;
  refreshToken: string; // зашифрован
  accessToken: string | null; // зашифрован
  accessExp: number; // мс UTC
  calTz: string;
  lastSync: number; // мс UTC
}

export interface Button {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface Keyboard {
  inline_keyboard: Button[][];
}
