export class AppSettings {
    /** Editor language */
    language = 'en';
    /** Hide the editor onboarding wizard on editor entry */
    hideEditorOnboarding = false;
    /** Per-section informational messages in editor areas */
    editorSectionMessages = new EditorSectionMessagesSettings();
    /** Web server port */
    uiPort = 1881;
    /** Security access to enable user and authentication */
    secureEnabled = false;
    /** Secret code to sign/verify tokens */
    secretCode = '';
    /** Expiration of authanticated token (15m)*/
    tokenExpiresIn = '1h';
    /** Enable refresh token HttpOnly cookie flow */
    enableRefreshCookieAuth = false;
    /** Expiration of refresh token (default 7d) */
    refreshTokenExpiresIn?: string;
    /** authentication are valid only for edit mode */
    secureOnlyEditor = false;
    /** Broadcast all tags, without check the frontend views */
    broadcastAll = false;
    /** Load HMI views on demand */
    lazyViewLoading = false;
    /** Smtp to send mails */
    smtp = new SmtpSettings();
    /** Telegram bot to send messages */
    telegram = new TelegramSettings();
    /** Images of the cameras of a network video recorder */
    cameras = new CamerasSettings();
    /** Daq store database */
    daqstore = new DaqStore();
    /** Alarms store settings */
    alarms = new AlarmsSettings();
    /** Logs settings */
    logs = new LogsSettings();
    /** Log Full enabled to log all setValue */
    logFull = false;
    /** User role enabled (default group) */
    userRole = false;
    /** Enable Node-Red */
    nodeRedEnabled = true;
    /** Node-RED access mode: secure | legacy-open */
    nodeRedAuthMode = 'secure';
    /** Enable Swagger */
    swaggerEnabled = false;
}

export class EditorSectionMessagesSettings {
    /** Hide the drivers/plugins notice shown in device connections */
    hideDevicePluginsNotice = false;
    /** Hide the AR markers notice shown in AR marker configuration */
    hideArMarkersNotice = false;

    constructor(settings: Partial<EditorSectionMessagesSettings> = null) {
        if (settings) {
            this.hideDevicePluginsNotice = !!settings.hideDevicePluginsNotice;
            this.hideArMarkersNotice = !!settings.hideArMarkersNotice;
        }
    }
}

export class SmtpSettings {
    /** Host address */
    host = '';
    /** Connection port */
    port = 587;
    /** Sender Email address */
    mailsender = '';
    /** authentication user */
    username = '';
    /** authentication password */
    password = '';

    constructor(smtp: SmtpSettings = null) {
        if (smtp) {
            this.host = smtp.host;
            this.port = smtp.port;
            this.mailsender = smtp.mailsender;
            this.username = smtp.username;
            this.password = smtp.password;
        }
    }
}

export class CameraSettings {
    name = '';
    /** Path of the image, or number of a channel of a Hikvision recorder */
    address = '';
}

export class CamerasSettings {
    enabled = true;
    /** Address of the recorder, for example http://192.168.1.64 */
    url = '';
    username = '';
    /** Never sent back by the server */
    password?: string;
    /** Also who is not logged in can see the cameras */
    public = false;
    list: CameraSettings[] = [];

    constructor(cameras: CamerasSettings = null) {
        if (cameras) {
            Object.assign(this, cameras);
            this.list = (cameras.list || []).map(camera => ({ ...camera }));
        }
    }
}

export class CameraTestResult {
    name: string;
    ok: boolean;
    error?: string;
}

export class TelegramSettings {
    /** Send the messages */
    enabled = true;
    /** Bot token, never sent back by the server */
    token?: string;
    /** Chat, group or channel ID */
    chat = '';
    /** First line of each message */
    title = '';
    /** Time zone of the times in the messages, for example America/Sao_Paulo */
    timeZone = '';
    /** Address of a own Bot API server */
    url?: string;

    constructor(telegram: TelegramSettings = null) {
        if (telegram) {
            Object.assign(this, telegram);
        }
    }
}

export class DaqStore {
    type = DaqStoreType.SQlite;
    varsion?: string;
    url?: string;
    host = '127.0.0.1';
    tableName = 'meters';
    configurationString = 'http::addr=localhost:9000;';
    organization?: string;
    credentials?: StoreCredentials;
    bucket?: string;
    database?: string;
    retention = DaqStoreRetentionType.year1;
    /** InfluxDB 2: store the samples with whole seconds, to save disk space */
    roundToSeconds?: boolean;

    constructor(daqstore: DaqStore = null) {
        if (daqstore) {
            this.type = daqstore.type;
            this.url = daqstore.url;
            this.host = daqstore.host;
            this.tableName = daqstore.tableName || 'meters';
            this.configurationString = daqstore.configurationString;
            this.organization = daqstore.organization;
            this.credentials = daqstore.credentials;
            this.bucket = daqstore.bucket;
            this.database = daqstore.database;
            this.retention = daqstore.retention || DaqStoreRetentionType.year1;
            this.roundToSeconds = daqstore.roundToSeconds;
        }
    }

    isEquals(store: DaqStore) {
        if (this.type === store.type && this.bucket === store.bucket && this.url === store.url &&
            this.host === store.host && this.tableName === store.tableName && this.configurationString === store.configurationString &&
            this.organization === store.organization && this.database === store.database &&
            (this.credentials && StoreCredentials.isEquals(this.credentials, store.credentials)) && this.retention === store.retention &&
            !!this.roundToSeconds === !!store.roundToSeconds) {
            return true;
        }
        return false;
    }
}

export class AlarmsSettings {
    retention = AlarmsRetentionType.year1;
}

export class LogsSettings {
    retention = DaqStoreRetentionType.none;
}

export class StoreCredentials {
    token?: string;
    username?: string;
    password?: string;

    static isEquals(a: StoreCredentials, b: StoreCredentials) {
        return (a.token === b.token && a.username === b.username && a.password === b.password);
    }
}

export enum DaqStoreType {
    SQlite = 'SQlite',
    influxDB = 'influxDB',
    influxDB18 = 'influxDB 1.8',
    TDengine = 'TDengine' ,
    questDB = 'questDB',
}

export enum influxDBVersionType {
    VERSION_18_FLUX = '1.8-flux',
    VERSION_20 = '2.0',
}

export enum DaqStoreRetentionType {
    none = 'none',
    day1 = 'day1',
    days2 = 'days2',
    days3 = 'days3',
    days7 = 'days7',
    days14 = 'days14',
    days30 = 'days30',
    days90 = 'days90',
    year1 = 'year1',
    year3 = 'year3',
    year5 = 'year5',
}

export enum AlarmsRetentionType {
    none = 'none',
    days7 = 'days7',
    days30 = 'days30',
    days90 = 'days90',
    year1 = 'year1',
    year3 = 'year3',
    year5 = 'year5',
}

export class MailMessage {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
}
