/**
 * Driver IEC 61850: MMS client for monitoring. Values are read by polling and, if enabled, updated by reports.
 * The driver never writes the value of a tag.
 * If the settings ask for reports, it reserves and enables report control blocks.
 * A control is activated only by 'operate': direct controls with normal security (e.g. reset of the LEDs). Who can ask for it
 * and which controls are allowed is decided by the commands manager, the driver only communicates.
 * If the settings ask to create the data sets, a block without data set is also configured for the driver:
 * its RptID and the name of the data set start with FUXA_, any other block or data set is left as it is.
 * If a folder is given, the COMTRADE records found there are copied to this server, the device keeps its files.
 *
 * Server scripts get the last events and the records with $getDevice(name, true): getEvents, getRecords, getRecord, getState.
 * Events and records are kept in the application data: devices/<device id>.
 *
 * Tag address: <logical device>/<logical node>.<data object>.<attribute>[<functional constraint>]
 *              e.g. IED1PROT/MMXU1.TotW.mag.f[MX]
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { join } = require('path');
const utils = require('../../utils');
const deviceUtils = require('../device-utils');
const { MmsClient } = require('./mms');
const comtrade = require('./comtrade');

const ADDRESS_REGEX = /^([^/\s]+)\/([^.\s]+)\.([^[\s]+)\[([A-Z]{2})\]$/;
const REPORT_REGEX = /^([^/\s]+)\/([^.$\s]+)[.$](?:(?:BR|RP)[.$])?([^.$\s]+)$/;
const COMMAND_REGEX = /^([^/\s]+)\/([^.$\s]+)\.([^.$\s]+)$/;
const DIRECT_CONTROL = 1;               // ctlModel: direct operate with normal security
const REMOTE_CONTROL = 3;               // orCat
const HIDDEN_CONSTRAINTS = new Set(['BR', 'RP', 'LG', 'GO', 'GS', 'MS', 'US', 'CO']);     // control blocks and controls
const READ_CHUNK = 10;                  // data objects per read request
const HISTORY_AGE = 30000;              // older report entries (buffered while offline) go to the history only
const CLOCK_AHEAD = 60000;              // a device clock ahead of this server is trusted up to this difference
const CLOSE_TIMEOUT = 2000;
const OWN_PREFIX = 'FUXA_';             // report id and data sets created by this driver
const RESERVE_TIME = 60;                // seconds a device keeps the block for this client after a lost connection
const REPORT_RETRY = 60000;             // next attempt to enable a block in use
const MAX_EVENTS = 50000;               // last events kept for the scripts
const EVENTS_FILE = 'events.jsonl';     // one event per line
const PHASES = { phsA: 'A', phsB: 'B', phsC: 'C', neut: 'N' };
const RECORDS_PERIOD = 60000;
const RECORD_REGEX = /^([\w-][\w.-]*)\.cfg$/i;
const VALIDITY = ['good', 'invalid', 'reserved', 'questionable'];

const OptionalField = { sequence: 1, time: 2, reason: 3, dataSet: 4, reference: 5, overflow: 6, entryId: 7, revision: 8, segmentation: 9 };
const TriggerOption = { dataChange: 1, qualityChange: 2 };
const TimeQuality = { clockFailure: 0x40, notSynchronized: 0x20 };

let nextSequence = Date.now();          // greater than any number given before a restart

function parseAddress(address) {
    const match = ADDRESS_REGEX.exec(String(address || '').trim());
    if (!match) {
        return null;
    }
    const [, domain, node, path, constraint] = match;
    const names = path.split('.');
    const object = [node, constraint, names[0]].join('$');
    return { domain, object, path: [object, ...names.slice(1)].join('$') };
}

function toAddress(domain, path) {
    const [node, constraint, ...names] = path.split('$');
    return `${domain}/${node}.${names.join('.')}[${constraint}]`;
}

const keyOf = (domain, item) => `${domain}/${item}`;

const shortHash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 8).toUpperCase();

/**
 * Leaves of a structured value: path -> { type, value }
 */
function flatten(spec, data, path, leaves) {
    if (spec && spec.type === 'structure' && data.type === 'structure') {
        spec.components.forEach((component, index) => {
            if (data.value[index]) {
                flatten(component.spec, data.value[index], `${path}$${component.name}`, leaves);
            }
        });
    } else if (!data.error) {
        leaves.set(path, data);
    }
    return leaves;
}

/**
 * Attribute 'q' or 't' of the closest parent of a leaf
 */
function siblingOf(leaves, path, name) {
    const names = path.split('$');
    for (let size = names.length - 1; size >= 3; size--) {
        const leaf = leaves.get([...names.slice(0, size), name].join('$'));
        if (leaf) {
            return leaf;
        }
    }
    return null;
}

const validityOf = bits => VALIDITY[bits[0] * 2 + bits[1]] || 'good';

/**
 * Value of a leaf for a tag: double point as 0 intermediate, 1 off, 2 on, 3 bad; quality as text; time as milliseconds
 */
function toTagValue(leaf, path, type) {
    let value = leaf.value;
    if (leaf.type === 'bit-string') {
        value = path.endsWith('$q') && value.length >= 2 ? validityOf(value) : value.reduce((total, bit) => total * 2 + bit, 0);
    } else if (leaf.type === 'utc-time') {
        value = value.time;
    } else if (leaf.type === 'octet-string') {
        value = value.toString('hex');
    }
    if (Array.isArray(value) || (typeof value === 'number' && !Number.isFinite(value))) {
        return null;
    }
    return typeof value === 'boolean' && type === 'Number' ? Number(value) : value;
}

function tagTypeOf(name, spec) {
    if (spec.type === 'boolean') {
        return 'Boolean';
    }
    if (['visible-string', 'mms-string', 'octet-string'].includes(spec.type) || (name === 'q' && spec.type === 'bit-string')) {
        return 'String';
    }
    return 'Number';
}

/**
 * Entries of a report: { id, dataSet, entryId, time, overflow, included: [{ index, data, reason }] }
 */
function parseReport(results) {
    let position = 0;
    const next = () => {
        if (position >= results.length) {
            throw new Error('truncated report');
        }
        return results[position++];
    };
    const report = { id: next().value };
    const fields = next().value;
    const has = name => !!fields[OptionalField[name]];
    if (has('sequence')) { next(); }
    if (has('time')) { report.time = next().value; }
    if (has('dataSet')) { report.dataSet = next().value; }
    if (has('overflow')) { report.overflow = next().value; }
    if (has('entryId')) { report.entryId = next().value; }
    if (has('revision')) { next(); }
    if (has('segmentation')) { next(); next(); }
    const indexes = next().value.flatMap((bit, index) => bit ? [index] : []);
    if (has('reference')) { position += indexes.length; }
    report.included = indexes.map(index => ({ index, data: next() }));
    if (has('reason')) {
        report.included.forEach(entry => { entry.reason = next().value; });
    }
    return report;
}

function Iec61850Client(_data, _logger, _events, _runtime) {
    let data = JSON.parse(JSON.stringify(_data));
    const logger = _logger;
    const events = _events;
    const runtime = _runtime;
    const self = this;

    let client = null;
    let generation = 0;             // changed by connect and disconnect, to ignore what belongs to an old connection
    let connected = false;
    let working = false;
    let lastStatus = '';
    let lastTimestampValue = 0;

    let tagMap = {};                // tagId -> tag with { target: { domain, object, path } }
    let objects = new Map();        // object key -> { domain, object, tagIds, leaves }
    let varsValue = {};
    let tagErrors = {};
    let chunkSize = READ_CHUNK;

    const types = new Map();        // item key -> type, kept between connections
    const names = new Map();        // domain -> variable names, kept between connections
    const lastEntries = new Map();  // buffered report control block -> last EntryID received
    const ownBlocks = new Set();    // blocks enabled before, a device keeps them reserved for this client for a while
    let reports = new Map();        // report id -> enabled control block { key, domain, item, buffered, members }
    let waiting = [];               // report requests to try again, their block was in use
    let waitingUntil = 0;
    const reportWarnings = new Map();       // request name -> last warning
    let updates = Promise.resolve();

    let journal = null;             // events of the tags that record their changes, null until the file is read
    let journalLines = 0;           // lines of the file, written again when most of them are old
    let journalCut = false;         // the last line of the file is not complete
    const journalKeys = new Set();
    const lastStates = new Map();   // tagId -> last value, kept between connections
    let records = null;             // record name -> summary, null until the folder is read
    let checkingRecords = false;
    let recordsCheckedAt = 0;
    const recordErrors = new Map();

    let commandNumber = 0;
    let commandError = null;        // reason given by the device for the command refused

    this.connect = async function () {
        const attempt = ++generation;
        if (client) {
            client.close();
            client = null;
        }
        const { host, port, timeout } = _getOptions();
        if (!host) {
            _emitStatus('connect-failed');
            throw new Error('missing address');
        }
        logger.info(`'${data.name}' try to connect ${host}:${port}`, true);
        const current = client = new MmsClient({ host, port, timeout });
        reports = new Map();
        waiting = [];
        current.on('report', results => _enqueue(() => attempt === generation && _onReport(results)));
        current.on('command-error', result => { commandError = result; });
        current.on('close', err => {
            if (attempt === generation && connected) {
                connected = false;
                logger.error(`'${data.name}' connection lost! ${err ? err.message : ''}`);
                _emitStatus('connect-error');
                _enqueue(() => attempt === generation && _clearVarsValue());
            }
        });
        try {
            await current.connect();
            _assertCurrent(attempt);
            await _enableReports(current);
            _assertCurrent(attempt);
        } catch (err) {
            current.close();
            if (attempt === generation) {
                _emitStatus('connect-error');
                _clearVarsValue();
            }
            throw err;
        }
        connected = true;
        chunkSize = READ_CHUNK;
        lastTimestampValue = Date.now();
        logger.info(`'${data.name}' connected!`, true);
        _emitStatus('connect-ok');
        this.polling();
    };

    this.disconnect = async function () {
        generation++;
        connected = false;
        const closing = client;
        const enabled = [...reports.values()];
        client = null;
        reports = new Map();
        if (closing) {
            const release = Promise.all(enabled.map(block => _write(closing, block, 'RptEna', 'boolean', false).catch(() => { })));
            await Promise.race([release, new Promise(resolve => setTimeout(resolve, CLOSE_TIMEOUT))]);
            await closing.close();
        }
        _emitStatus('connect-off');
        _clearVarsValue();
        logger.info(`'${data.name}' disconnected!`, true);
        return true;
    };

    this.polling = async function () {
        if (!connected || working) {
            return;     // a slow poll ends by itself: every request has a timeout that closes the connection
        }
        const attempt = generation;
        const current = client;
        working = true;
        try {
            if (objects.size) {
                await _loadTypes(current, [...objects.values()].map(({ domain, object }) => ({ domain, item: object })));
                await _readObjects(current, attempt);
            } else {
                await current.getDomains();     // keeps the connection status right without tags
            }
            if (waiting.length && attempt === generation && Date.now() >= waitingUntil) {
                await _runReportRequests(current, waiting);
            }
            _copyRecords(current);
            if (attempt === generation && connected) {
                lastTimestampValue = Date.now();
                if (lastStatus !== 'connect-ok') {
                    _emitStatus('connect-ok');
                }
            }
        } catch (err) {
            if (attempt === generation) {
                logger.error(`'${data.name}' polling error! ${err.message || err}`);
            }
        } finally {
            working = false;
        }
    };

    this.load = function (_d) {
        data = JSON.parse(JSON.stringify(_d));
        varsValue = {};
        tagErrors = {};
        tagMap = {};
        objects = new Map();
        records = null;
        recordsCheckedAt = 0;
        for (const id in data.tags) {
            const target = parseAddress(data.tags[id].address);
            if (!target) {
                logger.warn(`'${data.name}' tag ${data.tags[id].name} (${id}) invalid address '${data.tags[id].address}'`);
                continue;
            }
            tagMap[id] = { ...data.tags[id], id, target };
            const key = keyOf(target.domain, target.object);
            if (!objects.has(key)) {
                objects.set(key, { domain: target.domain, object: target.object, tagIds: [], leaves: new Map(), reported: new Map() });
            }
            objects.get(key).tagIds.push(id);
        }
        logger.info(`'${data.name}' data loaded (${Object.keys(tagMap).length})`, true);
    };

    this.getValues = () => varsValue;

    this.getValue = (id) => varsValue[id] ? { id, value: varsValue[id].value, ts: lastTimestampValue } : null;

    this.getStatus = () => lastStatus;

    this.getTagProperty = function (id) {
        return tagMap[id] ? { id, name: tagMap[id].name, type: tagMap[id].type, format: tagMap[id].format } : null;
    };

    this.setValue = async function (id) {
        logger.warn(`'${data.name}' setValue(${id}) ignored: the IEC 61850 driver is read only`);
        return false;
    };

    this.isConnected = () => connected;

    /**
     * Activate a control: <logical device>/<logical node>.<data object>. It is sent once, without answer it is not repeated
     * @param {*} origin text given to the device as the origin of the command
     */
    this.operate = async function (command, origin) {
        const match = COMMAND_REGEX.exec(command);
        if (!match) {
            throw new Error('invalid command');
        }
        return _operate(match.slice(1), String(origin || ''));
    };

    this.bindAddDaq = function (fnc) {
        this.addDaq = fnc;
    };
    this.addDaq = null;

    this.lastReadTimestamp = () => lastTimestampValue;

    this.getTagDaqSettings = (id) => (data.tags[id] ? data.tags[id].daq : null);

    this.setTagDaqSettings = (id, settings) => {
        if (data.tags[id]) {
            utils.mergeObjectsValues(data.tags[id].daq, settings);
        }
    };

    /**
     * Events after a sequence number, in the order received: [{ sequence, id, time, value, phases }], id is the tag.
     * An event buffered by the device has the time when it happened. The numbers go on after a restart.
     */
    this.getEvents = (after = 0) => _getJournal().filter(event => event.sequence > after);

    /**
     * Report control blocks enabled and those that failed, last check of the records and its error
     */
    this.getState = () => ({
        connected,
        reports: [...reports.values()].map(({ key, dataSet }) => ({ block: key, dataSet })),
        reportErrors: [...reportWarnings.values()],
        recordsCheckedAt: recordsCheckedAt || null,
        recordErrors: [...recordErrors.values()]
    });

    /**
     * Disturbance records copied from the device, the last one first: [{ name, time, duration, rate, peaks, active }]
     */
    this.getRecords = () => [..._getRecords().values()].sort((a, b) => b.time - a.time);

    /**
     * Samples of a record { times, analogs, digitals, ... } and its files { cfg, dat } in base64, null if it does not exist
     */
    this.getRecord = function (name, withFiles) {
        if (!_getRecords().has(name)) {
            return null;
        }
        const [cfg, dat] = _readRecordFiles(name);
        const record = { name, ...comtrade.parseRecord(cfg, dat, { localTime: _getOptions().recordsLocalTime }) };
        return withFiles ? { ...record, files: { cfg: cfg.toString('base64'), dat: dat.toString('base64') } } : record;
    };

    /**
     * Children of a node of the device model, a leaf has the tag address as id
     */
    this.browse = async function (node) {
        if (!connected) {
            throw new Error('not connected');
        }
        const current = client;
        const folder = (id, name) => ({ id, name, class: 1 });
        const id = node && node.id;
        if (!id) {
            return (await current.getDomains()).map(domain => folder(domain, domain));
        }
        const slash = id.indexOf('/');
        const domain = slash < 0 ? id : id.slice(0, slash);
        const path = slash < 0 ? '' : id.slice(slash + 1);
        const level = path ? path.split('$').length : 0;
        if (level < 3) {
            const prefix = path ? path + '$' : '';
            return (await _getNames(current, domain))
                .filter(name => name.startsWith(prefix) && name.split('$').length === level + 1)
                .map(name => name.slice(prefix.length))
                .filter(name => level !== 1 || !HIDDEN_CONSTRAINTS.has(name))
                .map(name => folder(`${domain}/${prefix}${name}`, name));
        }
        const object = path.split('$').slice(0, 3).join('$');
        let spec = await _getType(current, domain, object);
        for (const name of path.split('$').slice(3)) {
            spec = ((spec.components || []).find(component => component.name === name) || {}).spec || {};
        }
        return (spec.components || []).filter(component => component.spec.type !== 'array').map(component =>
            component.spec.type === 'structure' ? folder(`${id}$${component.name}`, component.name) : {
                id: toAddress(domain, `${path}$${component.name}`), name: component.name, class: 2, type: tagTypeOf(component.name, component.spec)
            });
    };

    function _getOptions() {
        const property = data.property || {};
        const options = property.options && typeof property.options === 'object' ? property.options : {};
        const [host, port] = String(property.address || '').trim().split(':');
        return {
            host,
            port: parseInt(port, 10) || 102,
            timeout: parseInt(options.timeout, 10) || 5000,
            reports: String(options.reports || '').split(/[\s,;]+/).filter(Boolean),
            createDataSets: options.createDataSets === true,
            keepInvalid: options.keepInvalid === true,
            recordsFolder: String(options.recordsFolder || '').trim().replace(/(.)\/+$/, '$1'),
            recordsLocalTime: options.recordsLocalTime === true
        };
    }

    function _assertCurrent(attempt) {
        if (attempt !== generation) {
            throw new Error('connection replaced');
        }
    }

    /** The values are updated one source at a time, in the order received */
    function _enqueue(action) {
        updates = updates.then(action).catch(err => logger.error(`'${data.name}' update error! ${err.message || err}`));
        return updates;
    }

    async function _getNames(current, domain) {
        if (!names.has(domain)) {
            names.set(domain, await current.getVariables(domain));
        }
        return names.get(domain);
    }

    async function _getType(current, domain, item) {
        const key = keyOf(domain, item);
        if (!types.has(key)) {
            types.set(key, await current.getType({ domain, item }));
        }
        return types.get(key);
    }

    /**
     * Types missing on the device are asked again at the next poll and reported once per tag
     */
    async function _loadTypes(current, items) {
        for (const { domain, item } of items) {
            try {
                await _getType(current, domain, item);
            } catch (err) {
                if (!current.connected) {
                    throw err;
                }
                const object = objects.get(keyOf(domain, item));
                for (const id of object ? object.tagIds : []) {
                    _setTagError(id, err.message);
                    varsValue[id] = await _composeEntry(tagMap[id], null, null, Date.now());
                }
            }
        }
    }

    async function _readObjects(current, attempt) {
        const pending = [...objects.entries()].filter(([key]) => types.has(key)).map(([, object]) => object);
        for (let start = 0; start < pending.length;) {
            const chunk = pending.slice(start, start + chunkSize);
            let results;
            try {
                results = await current.read(chunk.map(({ domain, object }) => ({ domain, item: object })));
            } catch (err) {
                if (!current.connected || chunk.length === 1) {
                    if (!current.connected) {
                        throw err;
                    }
                    results = [{ error: err.message }];
                } else {
                    chunkSize = Math.max(1, Math.floor(chunkSize / 2));     // too much for this device
                    continue;
                }
            }
            start += chunk.length;
            await _enqueue(async () => {
                if (attempt !== generation || !connected) {
                    return;
                }
                const changed = {};
                for (let index = 0; index < chunk.length; index++) {
                    const object = chunk[index];
                    if (objects.get(keyOf(object.domain, object.object)) !== object) {
                        continue;       // the tags were loaded again
                    }
                    const spec = types.get(keyOf(object.domain, object.object));
                    object.leaves = results[index].error ? new Map() : flatten(spec, results[index], object.object, new Map());
                    Object.assign(changed, await _updateTags(object, object.tagIds, Date.now(), results[index].error));
                }
                _saveDaq(changed);
                if (start >= pending.length) {
                    _emitValues();
                }
            });
        }
    }

    /**
     * Compose the tags of a data object from its leaves, return those to save in the history
     */
    async function _updateTags(object, tagIds, timestamp, error, { exactTime, newEvent } = {}) {
        const toDaq = {};
        for (const id of tagIds) {
            const tag = tagMap[id];
            const { path } = tag.target;
            const leaf = object.leaves.get(path);
            _setTagError(id, error || (leaf ? null : 'not found on the device'));
            let raw = leaf ? toTagValue(leaf, path, tag.type) : null;
            const quality = siblingOf(object.leaves, path, 'q');
            if (!/\$[qt]$/.test(path) && _isDiscarded(quality)) {
                raw = null;
            }
            if (!newEvent && !exactTime) {
                _addState(tag, raw, _eventTime(siblingOf(object.leaves, path, 't'), null, Date.now()), object.leaves);
            }
            const entry = await _composeEntry(tag, raw, varsValue[id], timestamp, exactTime);
            const toSave = deviceUtils.tagDaqToSave(entry, timestamp) || (newEvent && entry.daq && entry.daq.enabled && entry.daq.changed);
            if (raw !== null && toSave) {
                toDaq[id] = entry;
            }
            varsValue[id] = { ...entry, changed: false };
        }
        return toDaq;
    }

    async function _composeEntry(tag, raw, previous, timestamp, exactTime) {
        const value = raw === null ? null : await deviceUtils.tagValueCompose(raw, previous ? previous.value : null, tag, runtime);
        return { id: tag.id, rawValue: raw, value, type: tag.type, daq: data.tags[tag.id].daq, timestamp, changed: !previous || previous.rawValue !== raw, exactTime: !!exactTime, tagref: tag };
    }

    function _setTagError(id, error) {
        if (error && tagErrors[id] !== error) {
            logger.warn(`'${data.name}' tag ${tagMap[id].name} (${tagMap[id].address}) ${error}`);
        }
        tagErrors[id] = error;
    }

    /* ---- commands ---- */

    async function _operate([domain, node, name], origin) {
        const current = client;
        if (!connected || !current) {
            throw new Error('device not connected');
        }
        const [model] = await current.read([{ domain, item: `${node}$CF$${name}$ctlModel` }]);
        if (model.error || Number(model.value) !== DIRECT_CONTROL) {
            throw new Error(model.error || 'only a direct control with normal security can be operated');
        }
        const control = await _getType(current, domain, `${node}$CO$${name}`);
        const operate = (control.components || []).find(component => component.name === 'Oper');
        const now = Date.now();
        commandNumber = (commandNumber + 1) % 256;
        const values = {
            ctlVal: { boolean: true },
            operTm: { 'utc-time': 0 },
            orCat: { integer: REMOTE_CONTROL },
            orIdent: { 'octet-string': Buffer.from(origin).subarray(0, 64) },
            ctlNum: { unsigned: commandNumber, integer: commandNumber },
            T: { 'utc-time': now },
            Test: { boolean: false },
            Check: { 'bit-string': [0, 0] }
        };
        const fill = ({ name, spec }) => {
            if (spec.type === 'structure') {
                return { type: 'structure', value: spec.components.map(fill) };
            }
            const value = values[name] && values[name][spec.type];
            if (value === undefined) {
                throw new Error(`control with an unknown field ${name}: ${spec.type}`);
            }
            return { type: spec.type, value };
        };
        if (!operate || !(operate.spec.components || []).some(component => component.name === 'ctlVal')) {
            throw new Error('the device has no such control');
        }
        const request = fill(operate);
        commandError = null;
        if (client !== current || !current.connected) {
            throw new Error('device not connected');
        }
        try {
            await current.write({ domain, item: `${node}$CO$${name}$Oper` }, request);
        } catch (err) {
            const cause = commandError && commandError.type === 'structure' && commandError.value[4];
            throw new Error(`${err.message}${cause ? ` (AddCause ${cause.value})` : ''}`);
        }
    }

    /* ---- reports ---- */

    async function _write(current, block, name, type, value) {
        return current.write({ domain: block.domain, item: `${block.item}$${name}` }, { type, value });
    }

    /**
     * Enable the configured report control blocks, '*' takes one free instance of each block with tags in its data set.
     * A block in use by another client is never touched. Without reports the tags are still updated by polling.
     */
    async function _enableReports(current) {
        const { reports: configured, createDataSets } = _getOptions();
        const requests = [];
        const addGroup = group => requests.push({ name: group.map(({ domain, item }) => keyOf(domain, item)).join(' '), run: () => _enableFirst(current, group) });
        for (const name of configured) {
            if (name === '*') {
                (await _findReportGroups(current)).forEach(addGroup);
                continue;
            }
            const match = REPORT_REGEX.exec(name);
            if (match) {
                addGroup(['BR', 'RP'].map(constraint => ({ domain: match[1], item: `${match[2]}$${constraint}$${match[3]}`, configured: true })));
            } else {
                logger.warn(`'${data.name}' invalid report control block '${name}'`);
            }
        }
        if (createDataSets) {
            for (const domain of _getDomains()) {
                requests.push({ name: domain, run: () => _enableOwnDataSet(current, domain) });
            }
        }
        await _runReportRequests(current, requests);
    }

    /**
     * Enable the reports of each request, those with the block in use are tried again later
     */
    async function _runReportRequests(current, requests) {
        const inUse = [];
        for (const request of requests) {
            try {
                await request.run();
                reportWarnings.delete(request.name);
            } catch (err) {
                if (!current.connected) {
                    throw err;
                }
                if (err.inUse) {
                    inUse.push(request);
                }
                if (reportWarnings.get(request.name) !== err.message) {
                    reportWarnings.set(request.name, err.message);
                    logger.warn(`'${data.name}' no report enabled, polling only (${err.message})`);
                }
            }
        }
        if (current === client) {
            waiting = inUse;
            waitingUntil = Date.now() + REPORT_RETRY;
        }
    }

    const _getDomains = () => new Set([...objects.values()].map(object => object.domain));

    async function _findReportGroups(current) {
        const groups = new Map();
        for (const domain of _getDomains()) {
            for (const item of await _getNames(current, domain)) {
                if (/^[^$]+\$(BR|RP)\$[^$]+$/.test(item)) {
                    const key = keyOf(domain, item.replace(/\d{2}$/, ''));      // instances have a two digit suffix
                    groups.set(key, [...(groups.get(key) || []), { domain, item }]);
                }
            }
        }
        // the block used before has the entries buffered since then
        const used = block => lastEntries.has(keyOf(block.domain, block.item)) ? 0 : 1;
        return [...groups.values()].map(group => group.sort((a, b) => used(a) - used(b)));
    }

    /**
     * Enable the first available block of a group
     */
    async function _enableFirst(current, group) {
        const failures = [];
        for (const { domain, item, configured } of group) {
            try {
                if (await _enableReport(current, await _readBlock(current, domain, item), configured)) {
                    return;
                }
            } catch (err) {
                if (!current.connected) {
                    throw err;
                }
                failures.push(Object.assign(new Error(`${keyOf(domain, item)}: ${err.message}`), { inUse: err.inUse }));
            }
        }
        if (failures.length) {
            throw Object.assign(new Error(failures.map(err => err.message).join('; ')), { inUse: failures.some(err => err.inUse) });
        }
    }

    async function _readBlock(current, domain, item) {
        const [result] = await current.read([{ domain, item }]);
        if (result.error) {
            throw new Error(result.error);
        }
        const fields = flatten(await _getType(current, domain, item), result, '', new Map());
        return {
            key: keyOf(domain, item), domain, item, buffered: item.split('$')[1] === 'BR',
            field: name => (fields.get(`$${name}`) || {}).value,
            typeOf: name => (fields.get(`$${name}`) || {}).type
        };
    }

    const _inUse = message => Object.assign(new Error(message), { inUse: true });

    function _assertFree(block, own) {
        if (block.field('RptEna') || (!own && (block.field('Resv') || block.field('ResvTms')))) {
            throw _inUse('in use by another client');
        }
    }

    /**
     * Enable a block with its own data set, return false when the data set has no tag
     */
    async function _enableReport(current, block, configured) {
        const dataSet = block.field('DatSet');
        if (!configured && (!dataSet || String(block.field('RptID')).startsWith(OWN_PREFIX))) {
            return false;
        }
        if (!dataSet) {
            throw new Error('without data set');
        }
        const [domain, item] = dataSet.split('/');
        const members = await current.getDataSetMembers({ domain, item });
        if (!members.some(member => objects.has(_objectKey(member)))) {
            return false;
        }
        _assertFree(block, ownBlocks.has(block.key));
        await _startReport(current, block, block.field('RptID') || block.key, dataSet, members);
        return true;
    }

    const _objectKey = ({ domain, item }) => keyOf(domain, String(item).split('$').slice(0, 3).join('$'));

    /**
     * Reports of the status tags of a logical device that no other block has: the data set is created on the device
     */
    async function _enableOwnDataSet(current, domain) {
        const covered = new Set([...reports.values()].flatMap(block => block.members.map(_objectKey)));
        const members = [];
        for (const { object } of [...objects.values()].filter(item => item.domain === domain && item.object.split('$')[1] === 'ST')) {
            if (covered.has(keyOf(domain, object))) {
                continue;
            }
            try {
                await _getType(current, domain, object);        // one missing object and the device refuses the whole data set
                members.push({ domain, item: object });
            } catch (err) {
                if (!current.connected) {
                    throw err;
                }
            }
        }
        if (!members.length) {
            return;
        }
        members.sort((a, b) => a.item < b.item ? -1 : 1);
        const reportId = OWN_PREFIX + shortHash(`${data.id} ${domain}`);
        const block = await _findOwnBlock(current, domain, reportId);
        _assertFree(block, block.field('RptID') === reportId);
        const reservation = block.buffered ? 'ResvTms' : 'Resv';
        if (block.typeOf(reservation) && !block.field(reservation)) {
            await _write(current, block, reservation, block.typeOf(reservation), block.buffered ? RESERVE_TIME : true).catch(() => { });     // optional
        }
        const configure = (name, value) => _write(current, block, name, block.typeOf(name), value).catch(err => {
            throw new Error(`${block.key} ${name} not changed: ${err.message}`);
        });
        // other tags or another client, other name
        const dataSet = { domain, item: `LLN0$${OWN_PREFIX}${shortHash([data.id, ...members.map(member => member.item)].join())}` };
        const previous = block.field('DatSet');
        await _createDataSet(current, dataSet, members);
        if (block.field('RptID') !== reportId) {
            await configure('RptID', reportId);
        }
        if (previous !== keyOf(domain, dataSet.item)) {
            await configure('DatSet', keyOf(domain, dataSet.item));
            lastEntries.delete(block.key);          // the buffer starts again
            if (previous) {
                await current.deleteDataSet({ domain, item: previous.slice(previous.indexOf('/') + 1) }).catch(() => { });
            }
        }
        const triggers = block.field('TrgOps') || [];
        const wanted = Object.values(TriggerOption);
        if (wanted.some(bit => !triggers[bit])) {
            await configure('TrgOps', Array.from({ length: 6 }, (_, bit) => triggers[bit] || wanted.includes(bit) ? 1 : 0));
        }
        await _startReport(current, block, reportId, keyOf(domain, dataSet.item), members);
    }

    /**
     * The block configured before, or one without data set. The last one: a client with a fixed block usually has the first
     */
    async function _findOwnBlock(current, domain, reportId) {
        let refused = false;
        for (const constraint of ['BR', 'RP']) {
            const free = [];
            for (const item of (await _getNames(current, domain)).filter(name => /^LLN0\$(BR|RP)\$[^$]+$/.test(name) && name.split('$')[1] === constraint)) {
                let block;
                try {
                    block = await _readBlock(current, domain, item);
                } catch (err) {
                    if (!current.connected) {
                        throw err;
                    }
                    continue;
                }
                const own = block.field('RptID') === reportId;
                const dataSet = block.field('DatSet');
                if (own && (!dataSet || dataSet.startsWith(`${domain}/LLN0$${OWN_PREFIX}`))) {
                    return block;
                }
                if (!dataSet && !block.field('RptEna') && !block.field('Resv') && !block.field('ResvTms')) {
                    free.push(block);
                } else {
                    refused = true;
                }
            }
            if (free.length) {
                return free.pop();
            }
        }
        throw Object.assign(new Error(`${domain}: no free report control block without data set`), { inUse: refused });
    }

    async function _createDataSet(current, dataSet, members) {
        let existing = null;
        try {
            existing = await current.getDataSetMembers(dataSet);
        } catch (err) {
            if (!current.connected) {
                throw err;
            }
        }
        if (existing) {
            if (existing.map(_objectKey).join() !== members.map(_objectKey).join()) {
                throw new Error(`${keyOf(dataSet.domain, dataSet.item)} has other members`);
            }
            return;
        }
        try {
            await current.createDataSet(dataSet, members);
        } catch (err) {
            throw new Error(`${keyOf(dataSet.domain, dataSet.item)} with ${members.length} members not created: ${err.message}`);
        }
        logger.info(`'${data.name}' data set created: ${keyOf(dataSet.domain, dataSet.item)} (${members.length})`, true);
    }

    async function _startReport(current, { key, domain, item, buffered, field }, reportId, dataSet, members) {
        const block = { key, domain, item, buffered, dataSet };
        block.members = members.map(member => ({ ...member, object: String(member.item).split('$').slice(0, 3).join('$') }));
        for (const member of members.filter(member => objects.has(_objectKey(member)))) {
            await _getType(current, member.domain, member.item);
        }
        const fieldsWanted = [OptionalField.time, OptionalField.reason, ...(buffered ? [OptionalField.entryId, OptionalField.overflow] : [])];
        const optional = field('OptFlds') || [];
        if (fieldsWanted.some(bit => !optional[bit])) {
            await _write(current, block, 'OptFlds', 'bit-string', Array.from({ length: 10 }, (_, bit) => optional[bit] || fieldsWanted.includes(bit) ? 1 : 0))
                .catch(err => logger.warn(`'${data.name}' ${key} optional fields not changed: ${err.message}`));
        }
        if (buffered && lastEntries.has(key)) {
            await _write(current, block, 'EntryID', 'octet-string', lastEntries.get(key)).catch(() => { });    // no longer in the buffer: all is sent
        }
        reports.set(reportId, block);       // before enabling, the first report comes at once
        try {
            await _write(current, block, 'RptEna', 'boolean', true);
        } catch (err) {
            reports.delete(reportId);
            throw err;
        }
        ownBlocks.add(key);
        logger.info(`'${data.name}' reports enabled: ${key} (${dataSet})`, true);
    }

    async function _onReport(results) {
        const report = parseReport(results);
        const block = reports.get(report.id) || [...reports.values()].find(item => report.dataSet && item.dataSet === report.dataSet);
        if (!block) {
            return;
        }
        if (report.overflow && lastEntries.has(block.key)) {
            logger.warn(`'${data.name}' ${block.key} buffer overflow, some events were lost`);
        }
        const touched = new Map();
        for (const { index, data: value, reason } of report.included) {
            const member = block.members[index];
            const key = member && keyOf(member.domain, member.object);
            const object = objects.get(key);
            if (!object || value.error) {
                continue;
            }
            if (!touched.has(key)) {
                touched.set(key, { object, leaves: new Map(), event: false });
            }
            const entry = touched.get(key);
            flatten(types.get(keyOf(member.domain, member.item)), value, member.item, entry.leaves);
            entry.event = entry.event || !reason || !!(reason[1] || reason[2] || reason[3]);    // data, quality change or update
        }
        const now = Date.now();
        for (const { object, leaves, event } of touched.values()) {
            // history of each tag with the time of its own event
            const live = [];
            for (const id of object.tagIds) {
                const { path } = tagMap[id].target;
                const quality = siblingOf(leaves, path, 'q');
                if (!leaves.has(path) && !quality) {
                    continue;
                }
                // a poll may have seen the change just before the report: the event is saved anyway, with its own time
                const raw = leaves.has(path) ? toTagValue(leaves.get(path), path, tagMap[id].type) : null;
                const newEvent = event && raw !== null && object.reported.get(id) !== raw;
                object.reported.set(id, raw);
                const time = event ? _eventTime(siblingOf(leaves, path, 't'), report.time, now) : now;
                if (newEvent && !_isDiscarded(quality)) {
                    _addEvent(tagMap[id], raw, time, leaves);
                }
                if (now - time > HISTORY_AGE) {
                    await _saveOldEvent(tagMap[id], leaves, quality, time);
                } else {
                    live.push([id, time, newEvent]);
                }
            }
            if (live.length) {
                leaves.forEach((leaf, path) => object.leaves.set(path, leaf));
                for (const [id, time, newEvent] of live) {
                    _saveDaq(await _updateTags(object, [id], time, null, { exactTime: time !== now, newEvent }));
                }
            }
        }
        if (block.buffered && report.entryId) {
            lastEntries.set(block.key, report.entryId);
        }
        lastTimestampValue = now;
        _emitValues();
    }

    /**
     * Time of the event given by the device, if its clock can be trusted
     */
    function _eventTime(leaf, entryTime, now) {
        const time = leaf && leaf.type === 'utc-time' && !(leaf.value.quality & (TimeQuality.clockFailure | TimeQuality.notSynchronized))
            ? leaf.value.time : null;
        const value = time || (leaf ? now : entryTime) || now;
        return value - now > CLOCK_AHEAD ? now : value;
    }

    const _isDiscarded = quality => !!quality && validityOf(quality.value) === 'invalid' && !_getOptions().keepInvalid;

    /* ---- events for the scripts ---- */

    const _isEventTag = ({ id, target }) => {
        const daq = data.tags[id].daq;
        return target.object.split('$')[1] === 'ST' && !!daq && daq.enabled && daq.changed;
    };

    const _dataPath = () => runtime && runtime.settings && runtime.settings.workDir
        ? join(runtime.settings.workDir, 'devices', String(data.id).replace(/[^\w-]/g, '_')) : null;

    const _eventKey = ({ id, time, value }) => [id, time, value].join();

    function _getJournal() {
        if (journal) {
            return journal;
        }
        const file = _dataPath() && join(_dataPath(), EVENTS_FILE);
        const content = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const lines = content.split('\n').filter(Boolean);
        journal = [];
        journalLines = lines.length;
        journalCut = !!content && !content.endsWith('\n');
        const last = new Map();
        for (const line of lines.slice(-MAX_EVENTS)) {
            try {
                const event = { sequence: nextSequence++, ...JSON.parse(line) };
                journal.push(event);
                journalKeys.add(_eventKey(event));
                if (!last.has(event.id) || last.get(event.id).time <= event.time) {
                    last.set(event.id, event);
                }
            } catch (err) {
                logger.warn(`'${data.name}' event ignored: ${err.message}`);        // a line cut by a power failure
            }
        }
        last.forEach(({ value }, id) => lastStates.has(id) || lastStates.set(id, value));
        return journal;
    }

    /**
     * A poll finds the changes without a report, the first value of a tag is not a change
     */
    function _addState(tag, raw, time, leaves) {
        if (raw === null || !_isEventTag(tag)) {
            return;
        }
        _getJournal();
        if (lastStates.has(tag.id) && lastStates.get(tag.id) !== raw) {
            _addEvent(tag, raw, time, leaves);
        }
        lastStates.set(tag.id, raw);
    }

    function _addEvent(tag, raw, time, leaves) {
        if (!_isEventTag(tag)) {
            return;
        }
        const events = _getJournal();
        const event = { id: tag.id, time, value: raw };
        const key = _eventKey(event);
        if (journalKeys.has(key)) {
            return;         // the same change, seen by a poll and by a report
        }
        const parent = tag.target.path.split('$').slice(0, -1).join('$');
        const phases = Object.keys(PHASES).filter(name => (leaves.get(`${parent}$${name}`) || {}).value === true).map(name => PHASES[name]).join('');
        if (phases) {
            event.phases = phases;
        }
        lastStates.set(tag.id, raw);
        journalKeys.add(key);
        events.push({ sequence: nextSequence++, ...event });
        if (events.length > MAX_EVENTS) {
            journalKeys.delete(_eventKey(events.shift()));
        }
        _writeEvent(event);
    }

    function _writeEvent(event) {
        const folder = _dataPath();
        if (!folder) {
            return;
        }
        try {
            const file = join(folder, EVENTS_FILE);
            fs.mkdirSync(folder, { recursive: true });
            if (++journalLines > 2 * MAX_EVENTS) {
                fs.writeFileSync(file + '.tmp', journal.map(({ sequence, ...rest }) => JSON.stringify(rest) + '\n').join(''));
                fs.renameSync(file + '.tmp', file);
                journalLines = journal.length;
            } else {
                fs.appendFileSync(file, (journalCut ? '\n' : '') + JSON.stringify(event) + '\n');
            }
            journalCut = false;
        } catch (err) {
            logger.error(`'${data.name}' event not written: ${err.message}`);
        }
    }

    /* ---- disturbance records ---- */

    const _recordsPath = () => _dataPath() && join(_dataPath(), 'records');

    function _readRecordFiles(name) {
        return ['.cfg', '.dat'].map(extension => fs.readFileSync(join(_recordsPath(), name + extension)));
    }

    function _addRecord(name, cfg, dat) {
        const record = comtrade.parseRecord(cfg, dat, { localTime: _getOptions().recordsLocalTime });
        records.set(name, { name, ...comtrade.summarize(record) });
    }

    function _getRecords() {
        const folder = _recordsPath();
        if (!records) {
            records = new Map();
            const files = folder && fs.existsSync(folder) ? fs.readdirSync(folder) : [];
            for (const name of files.filter(file => file.endsWith('.cfg')).map(file => file.slice(0, -4))) {
                try {
                    _addRecord(name, ..._readRecordFiles(name));
                } catch (err) {
                    logger.warn(`'${data.name}' record ${name} ignored: ${err.message}`);
                }
            }
        }
        return records;
    }

    /**
     * Copy the new records, in the background: the requests take turns with those of the polling
     */
    async function _copyRecords(current) {
        const { recordsFolder } = _getOptions();
        if (!recordsFolder || !_recordsPath() || checkingRecords || Date.now() - recordsCheckedAt < RECORDS_PERIOD) {
            return;
        }
        checkingRecords = true;
        try {
            const names = await _findRecords(current, recordsFolder);
            recordErrors.delete('');
            for (const [file, name] of names.filter(([, name]) => !_getRecords().has(name)).reverse()) {
                try {
                    await _copyRecord(current, `${recordsFolder.replace(/\/$/, '')}/${file}`, name);
                    recordErrors.delete(name);
                } catch (err) {
                    if (!current.connected) {
                        return;
                    }
                    _warnRecord(name, err);         // tried again: the device may be writing it
                }
            }
        } catch (err) {
            if (current.connected) {
                _warnRecord('', err);
            }
        } finally {
            checkingRecords = false;
            recordsCheckedAt = current.connected ? Date.now() : 0;
        }
    }

    /**
     * Records of the folder: [[file, name]]. Some devices list only the root, with the files of their folders
     */
    async function _findRecords(current, folder) {
        const find = async path => (await current.getFiles(path))
            .map(({ name }) => RECORD_REGEX.exec(name.split(/[\\/]/).pop())).filter(Boolean);
        let error = null;
        const names = await find(folder).catch(err => { error = err; return []; });
        if (!names.length && folder !== '/' && current.connected) {
            names.push(...await find('/').catch(() => []));
        }
        if (!names.length && error) {
            throw error;
        }
        return names;
    }

    async function _copyRecord(current, file, name) {
        const cfg = await current.readFile(file);
        const extension = file.slice(-4) === '.CFG' ? '.DAT' : '.dat';
        const dat = await current.readFile(file.slice(0, -4) + extension);
        comtrade.parseRecord(cfg, dat);             // only complete records are kept
        const folder = _recordsPath();
        fs.mkdirSync(folder, { recursive: true });
        for (const [suffix, content] of [['.dat', dat], ['.cfg', cfg]]) {       // the configuration last: with it the record is complete
            const target = join(folder, name + suffix);
            fs.writeFileSync(target + '.tmp', content);
            fs.renameSync(target + '.tmp', target);
        }
        _addRecord(name, cfg, dat);
        logger.info(`'${data.name}' record copied: ${file}`, true);
    }

    function _warnRecord(name, err) {
        if (recordErrors.get(name) !== err.message) {
            recordErrors.set(name, err.message);
            logger.warn(`'${data.name}' ${name ? `record ${name}` : 'records'} not copied: ${err.message}`);
        }
    }

    /**
     * Event buffered by the device while offline: saved if the tag records its changes, the current value stays
     */
    async function _saveOldEvent(tag, leaves, quality, time) {
        const { path } = tag.target;
        const daq = data.tags[tag.id].daq;
        const leaf = leaves.get(path);
        const raw = leaf ? toTagValue(leaf, path, tag.type) : null;
        if (raw !== null && !_isDiscarded(quality) && daq && daq.enabled && daq.changed) {
            _saveDaq({ [tag.id]: await _composeEntry(tag, raw, null, time, true) });
        }
    }

    function _saveDaq(changed) {
        if (self.addDaq && !utils.isEmptyObject(changed)) {
            self.addDaq(changed, data.name, data.id);
        }
    }

    function _clearVarsValue() {
        for (const id in varsValue) {
            varsValue[id].value = null;
            varsValue[id].rawValue = null;
        }
        _emitValues();
    }

    function _emitValues() {
        events.emit('device-value:changed', { id: data.id, values: varsValue });
    }

    function _emitStatus(status) {
        lastStatus = status;
        events.emit('device-status:changed', { id: data.id, status });
    }
}

module.exports = {
    init: function () { },
    create: function (data, logger, events, manager, runtime) {
        return new Iec61850Client(data, logger, events, runtime);
    },
    _test: { parseAddress, toAddress, parseReport, toTagValue }
};
