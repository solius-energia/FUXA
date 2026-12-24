/**
 * MMS client (ISO 9506) over TCP as used by IEC 61850-8-1: TPKT, COTP, ISO session, ISO presentation, ACSE.
 * Only what a monitoring client needs: name lists, data sets, types, read, information reports, list and read files,
 * write (used for the report control blocks and the allowed commands), create and delete a data set.
 */

'use strict';

const net = require('net');
const EventEmitter = require('events');

const LOCAL_PDU_SIZE = 65000;
const MAX_TPKT_SIZE = 65535;
const MAX_FILE_SIZE = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT = 5000;

const ObjectClass = { variable: 0, dataSet: 2, domain: 9 };

const DATA_ACCESS_ERRORS = ['object-invalidated', 'hardware-fault', 'temporarily-unavailable', 'object-access-denied',
    'object-undefined', 'invalid-address', 'type-unsupported', 'type-inconsistent', 'object-attribute-inconsistent',
    'object-access-unsupported', 'object-non-existent', 'object-value-invalid'];

/* ---- BER ---- */

/** A tag of two bytes is given as one number, as parse returns it */
function tlv(tag, ...parts) {
    const content = Buffer.concat(parts.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
    const size = content.length;
    let length;
    if (size < 0x80) {
        length = [size];
    } else if (size < 0x100) {
        length = [0x81, size];
    } else if (size < 0x10000) {
        length = [0x82, size >> 8, size & 0xff];
    } else {
        length = [0x83, size >> 16, (size >> 8) & 0xff, size & 0xff];
    }
    return Buffer.concat([Buffer.from([...(tag > 0xff ? [tag >> 8, tag & 0xff] : [tag]), ...length]), content]);
}

function berInteger(value) {
    let rest = BigInt(value);
    const bytes = [];
    do {
        bytes.unshift(Number(rest & 0xffn));
        rest >>= 8n;
    } while (!((rest === 0n && !(bytes[0] & 0x80)) || (rest === -1n && (bytes[0] & 0x80))));
    return Buffer.from(bytes);
}

function toNumber(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : String(value);
}

function readInteger(buffer) {
    return buffer.length ? toNumber(BigInt.asIntN(buffer.length * 8, BigInt('0x' + buffer.toString('hex')))) : 0;
}

function readUnsigned(buffer) {
    return buffer.length ? toNumber(BigInt('0x' + buffer.toString('hex'))) : 0;
}

/**
 * Elements of a BER content: [{ tag, content }], a multi-byte tag is returned as its bytes in one number
 */
function parse(buffer) {
    const elements = [];
    let offset = 0;
    const next = () => {
        if (offset >= buffer.length) {
            throw new Error('truncated BER element');
        }
        return buffer[offset++];
    };
    while (offset < buffer.length) {
        let tag = next();
        if ((tag & 0x1f) === 0x1f) {
            let byte;
            do {
                byte = next();
                tag = tag * 256 + byte;
            } while (byte & 0x80);
        }
        let length = next();
        if (length & 0x80) {
            let count = length & 0x7f;
            if (!count || count > 4) {
                throw new Error('unsupported BER length');
            }
            length = 0;
            while (count--) {
                length = length * 256 + next();
            }
        }
        if (offset + length > buffer.length) {
            throw new Error('truncated BER element');
        }
        elements.push({ tag, content: buffer.subarray(offset, offset + length) });
        offset += length;
    }
    return elements;
}

const child = (elements, tag) => elements.find(element => element.tag === tag);

/* ---- MMS data ---- */

function readBits(buffer) {
    const size = Math.max(0, (buffer.length - 1) * 8 - (buffer[0] || 0));
    return Array.from({ length: size }, (_, index) => (buffer[1 + (index >> 3)] >> (7 - (index & 7))) & 1);
}

function readUtcTime(buffer) {
    if (buffer.length < 8) {
        return { time: null, quality: 0 };
    }
    const fraction = buffer.readUIntBE(4, 3) / 0x1000000;
    return { time: buffer.readUInt32BE(0) * 1000 + Math.round(fraction * 1000), quality: buffer[7] };
}

function readBinaryTime(buffer) {
    const day = buffer.length >= 6 ? buffer.readUInt16BE(4) : 0;
    return Date.UTC(1984, 0, 1) + day * 86400000 + buffer.readUInt32BE(0);
}

/**
 * MMS Data to { type, value }, a structure or an array has a list of { type, value }
 */
function decodeData({ tag, content }) {
    switch (tag) {
        case 0xa1: return { type: 'array', value: parse(content).map(decodeData) };
        case 0xa2: return { type: 'structure', value: parse(content).map(decodeData) };
        case 0x83: return { type: 'boolean', value: content[0] !== 0 };
        case 0x84: return { type: 'bit-string', value: readBits(content) };
        case 0x85: return { type: 'integer', value: readInteger(content) };
        case 0x86: return { type: 'unsigned', value: readUnsigned(content) };
        case 0x87: return { type: 'float', value: content.length === 9 ? content.readDoubleBE(1) : Number(content.readFloatBE(1).toPrecision(7)) };
        case 0x89: return { type: 'octet-string', value: Buffer.from(content) };
        case 0x8a: return { type: 'visible-string', value: content.toString('latin1') };
        case 0x8c: return { type: 'binary-time', value: readBinaryTime(content) };
        case 0x90: return { type: 'mms-string', value: content.toString('utf8') };
        case 0x91: return { type: 'utc-time', value: readUtcTime(content) };
        default: return { type: 'unknown', value: null };
    }
}

function encodeData({ type, value }) {
    switch (type) {
        case 'boolean': return tlv(0x83, [value ? 0xff : 0]);
        case 'unsigned': return tlv(0x86, berInteger(value));
        case 'integer': return tlv(0x85, berInteger(value));
        case 'octet-string': return tlv(0x89, value);
        case 'visible-string': return tlv(0x8a, Buffer.from(value, 'latin1'));
        case 'bit-string': {
            const bytes = Buffer.alloc(Math.ceil(value.length / 8));
            value.forEach((bit, index) => { bytes[index >> 3] |= bit ? 0x80 >> (index & 7) : 0; });
            return tlv(0x84, [bytes.length * 8 - value.length], bytes);
        }
        case 'utc-time': {
            const bytes = Buffer.alloc(8);
            bytes.writeUInt32BE(Math.floor(value / 1000), 0);
            bytes.writeUIntBE(Math.floor((value % 1000) / 1000 * 0x1000000), 4, 3);
            bytes[7] = value ? 0x0a : 0;        // accuracy of 10 bits: 1 ms
            return tlv(0x91, bytes);
        }
        case 'structure': return tlv(0xa2, ...value.map(encodeData));
        default: throw new Error(`cannot write the type ${type}`);
    }
}

/**
 * MMS TypeDescription to { type, components: [{ name, spec }] | element }
 */
function decodeType({ tag, content }) {
    if (tag === 0xa2) {
        const components = child(parse(content), 0xa1);
        return {
            type: 'structure',
            components: parse(components ? components.content : Buffer.alloc(0)).map(component => {
                const fields = parse(component.content);
                const name = child(fields, 0x80);
                return { name: name ? name.content.toString('latin1') : '', spec: decodeType(parse(child(fields, 0xa1).content)[0]) };
            })
        };
    }
    if (tag === 0xa1) {
        const fields = parse(content);
        const size = child(fields, 0x81);
        return { type: 'array', size: size ? readUnsigned(size.content) : 0, element: decodeType(parse(child(fields, 0xa2).content)[0]) };
    }
    const simple = {
        0x83: 'boolean', 0x84: 'bit-string', 0x85: 'integer', 0x86: 'unsigned', 0xa7: 'float', 0x89: 'octet-string', 0x8a: 'visible-string',
        0x8c: 'binary-time', 0x90: 'mms-string', 0x91: 'utc-time'
    }[tag];
    return { type: simple || 'unknown', size: simple === 'bit-string' ? Math.abs(readInteger(content)) : undefined };
}

const decodeAccessResult = element => element.tag === 0x80
    ? { error: DATA_ACCESS_ERRORS[element.content[0]] || `data access error ${element.content[0]}` }
    : decodeData(element);

/* ---- MMS requests ---- */

const FileService = { open: 0xbf48, read: 0x9f49, readResponse: 0xbf49, close: 0x9f4a, directory: 0xbf4d };

const text = value => Buffer.from(value, 'latin1');
const domainSpecific = ({ domain, item }) => tlv(0xa1, tlv(0x1a, text(domain)), tlv(0x1a, text(item)));
const variableList = variables => tlv(0xa0, ...variables.map(variable => tlv(0x30, tlv(0xa0, domainSpecific(variable)))));

const INITIATE = tlv(0xa8,
    tlv(0x80, berInteger(LOCAL_PDU_SIZE)), tlv(0x81, [5]), tlv(0x82, [5]), tlv(0x83, [10]),
    tlv(0xa4, tlv(0x80, [1]), tlv(0x81, [0x05, 0xf1, 0x00]),
        tlv(0x82, [0x03, 0xee, 0x1c, 0x00, 0x00, 0x04, 0x08, 0x00, 0x00, 0x79, 0xef, 0x18])));

const BER = tlv(0x30, tlv(0x06, [0x51, 0x01]));

function connectSpdu(selectors) {
    const aarq = tlv(0x60,
        tlv(0xa1, tlv(0x06, [0x28, 0xca, 0x22, 0x02, 0x03])),          // application context: MMS
        tlv(0xa2, tlv(0x06, [0x29, 0x01, 0x87, 0x67, 0x01])), tlv(0xa3, tlv(0x02, [12])),
        tlv(0xa6, tlv(0x06, [0x29, 0x01, 0x87, 0x67])), tlv(0xa7, tlv(0x02, [12])),
        tlv(0xbe, tlv(0x28, tlv(0x06, [0x51, 0x01]), tlv(0x02, [3]), tlv(0xa0, INITIATE))));
    const presentation = tlv(0x31,
        tlv(0xa0, tlv(0x80, [1])),
        tlv(0xa2,
            tlv(0x81, selectors.localPresentation), tlv(0x82, selectors.presentation),
            tlv(0xa4,
                tlv(0x30, tlv(0x02, [1]), tlv(0x06, [0x52, 0x01, 0x00, 0x01]), BER),            // ACSE
                tlv(0x30, tlv(0x02, [3]), tlv(0x06, [0x28, 0xca, 0x22, 0x02, 0x01]), BER)),     // MMS
            tlv(0x61, tlv(0x30, tlv(0x02, [1]), tlv(0xa0, aarq)))));
    return spdu(0x0d,
        spdu(0x05, [0x13, 0x01, 0x00, 0x16, 0x01, 0x02]), spdu(0x14, [0x00, 0x02]),
        spdu(0x33, selectors.localSession), spdu(0x34, selectors.session), spdu(0xc1, presentation));
}

/** Session parameters have their own length encoding: one byte, or 0xff and two bytes */
function spdu(code, ...parts) {
    const content = Buffer.concat(parts.map(part => Buffer.from(part)));
    const length = content.length < 0xff ? [content.length] : [0xff, content.length >> 8, content.length & 0xff];
    return Buffer.concat([Buffer.from([code, ...length]), content]);
}

function parseSpdu(buffer) {
    const parameters = [];
    let offset = 0;
    while (offset + 1 < buffer.length) {
        const code = buffer[offset++];
        let length = buffer[offset++];
        if (length === 0xff) {
            length = buffer.readUInt16BE(offset);
            offset += 2;
        }
        parameters.push({ tag: code, content: buffer.subarray(offset, offset + length) });
        offset += length;
    }
    return parameters;
}

/**
 * MMS (or ACSE) PDU of the presentation user data: 61 { 30 { context id, [0] pdu } }
 */
function presentationData(buffer) {
    const list = parse(child(parse(buffer), 0x61).content)[0];
    return parse(child(parse(list.content), 0xa0).content)[0];
}

/**
 * Events: 'report' (list of access results of the variable list 'RPT'), 'close' (error or undefined)
 */
class MmsClient extends EventEmitter {

    constructor(options = {}) {
        super();
        this.options = {
            port: 102,
            timeout: DEFAULT_TIMEOUT,
            ...options,
            selectors: {
                transport: [0, 1], session: [0, 1], presentation: [0, 0, 0, 1],
                localTransport: [0, 1], localSession: [0, 1], localPresentation: [0, 0, 0, 1],
                ...options.selectors
            }
        };
        this.connected = false;
        this.maxPduSize = LOCAL_PDU_SIZE;
        this.maxOutstanding = 1;
        this._invokeId = 0;
        this._pending = new Map();
        this._waiting = [];
        this._received = Buffer.alloc(0);
        this._segments = [];
        this._tpduSize = 1024;
        this._closed = false;
        this._onAssociation = null;
    }

    connect() {
        const { host, port, timeout } = this.options;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => this._close(new Error('association timeout')), timeout);
            this._onAssociation = (err) => {
                clearTimeout(timer);
                this._onAssociation = null;
                err ? reject(err) : resolve();
            };
            this._socket = net.connect({ host, port });
            this._socket.setNoDelay(true);
            this._socket.setKeepAlive(true, 10000);
            this._socket.on('connect', () => this._sendConnectionRequest());
            this._socket.on('data', chunk => this._onData(chunk));
            this._socket.on('error', err => this._close(err));
            this._socket.on('close', () => this._close(new Error('connection closed by the device')));
        });
    }

    /**
     * Conclude the association and close the socket
     */
    async close() {
        if (this._closed) {
            return;
        }
        if (this.connected) {
            await new Promise(resolve => {
                const timer = setTimeout(resolve, 1000);
                this._onConclude = () => { clearTimeout(timer); resolve(); };
                this.once('close', this._onConclude);
                this._sendMms(tlv(0x8b));
            });
        }
        this._close();
    }

    async getDomains() {
        return this._getNameList(ObjectClass.domain, tlv(0x80));
    }

    async getVariables(domain) {
        return this._getNameList(ObjectClass.variable, tlv(0x81, text(domain)));
    }

    async getDataSets(domain) {
        return this._getNameList(ObjectClass.dataSet, tlv(0x81, text(domain)));
    }

    /**
     * Members of a data set: [{ domain, item }]
     */
    async getDataSetMembers(variable) {
        const response = await this._request(tlv(0xac, domainSpecific(variable)), 0xac);
        const members = child(response, 0xa1);
        return parse(members ? members.content : Buffer.alloc(0)).map(member => {
            const specification = child(parse(member.content), 0xa0);
            const name = specification && parse(specification.content)[0];
            const names = name && name.tag === 0xa1 ? parse(name.content).map(part => part.content.toString('latin1')) : [];
            return { domain: names[0], item: names[1] };
        });
    }

    async createDataSet(name, members) {
        await this._request(tlv(0xab, domainSpecific(name), variableList(members)), 0x8b);
    }

    async deleteDataSet(name) {
        const response = await this._request(tlv(0xad, tlv(0x80, [0]), tlv(0xa1, domainSpecific(name))), 0xad);
        const deleted = child(response, 0x81);
        if (!deleted || !readUnsigned(deleted.content)) {
            throw new Error('data set not deleted');
        }
    }

    async getType(variable) {
        const response = await this._request(tlv(0xa6, tlv(0xa0, domainSpecific(variable))), 0xa6);
        return decodeType(parse(child(response, 0xa2).content)[0]);
    }

    /**
     * Read a list of variables: [{ type, value } | { error }] in the same order
     */
    async read(variables) {
        const response = await this._request(tlv(0xa4, tlv(0xa1, variableList(variables))), 0xa4);
        const results = parse(child(response, 0xa1).content).map(decodeAccessResult);
        if (results.length !== variables.length) {
            throw new Error(`read returned ${results.length} of ${variables.length} values`);
        }
        return results;
    }

    async write(variable, data) {
        const response = await this._request(tlv(0xa5, variableList([variable]), tlv(0xa0, encodeData(data))), 0xa5);
        if (!response[0] || response[0].tag !== 0x81) {
            throw new Error(DATA_ACCESS_ERRORS[response[0] && response[0].content[0]] || 'write failed');
        }
    }

    /**
     * Files of a folder: [{ name, size }]
     */
    async getFiles(folder) {
        const files = [];
        let more = true;
        while (more) {
            const last = files[files.length - 1];
            const response = await this._request(tlv(FileService.directory, tlv(0xa0, tlv(0x19, text(folder))),
                ...(last ? [tlv(0xa1, tlv(0x19, text(last.name)))] : [])), FileService.directory);
            const list = child(response, 0xa0);
            let entries = parse(list ? list.content : Buffer.alloc(0));
            if (entries.length === 1 && parse(entries[0].content).every(({ tag }) => tag === 0x30)) {
                entries = parse(entries[0].content);        // the list has its own sequence
            }
            const page = entries.map(({ content }) => {
                const fields = parse(content);
                const size = child(parse(child(fields, 0xa1).content), 0x80);
                return { name: parse(child(fields, 0xa0).content).map(part => part.content.toString('latin1')).join(''), size: size ? readUnsigned(size.content) : 0 };
            });
            const moreFollows = child(response, 0x81);
            more = page.length > 0 && !!moreFollows && moreFollows.content[0] !== 0 && page[page.length - 1].name !== (last && last.name);
            files.push(...page);
        }
        return files;
    }

    async readFile(name) {
        const opened = await this._request(tlv(FileService.open, tlv(0xa0, tlv(0x19, text(name))), tlv(0x81, [0])), FileService.open);
        const handle = child(opened, 0x80).content;
        const parts = [];
        let size = 0;
        try {
            for (let more = true; more;) {
                const response = await this._request(tlv(FileService.read, handle), FileService.readResponse);
                const data = child(response, 0x80);
                const moreFollows = child(response, 0x81);
                more = !moreFollows || moreFollows.content[0] !== 0;
                parts.push(Buffer.from(data ? data.content : []));
                size += parts[parts.length - 1].length;
                if (size > MAX_FILE_SIZE || (more && !parts[parts.length - 1].length)) {
                    throw new Error(`file ${name} not read`);
                }
            }
        } finally {
            await this._request(tlv(FileService.close, handle), FileService.close).catch(() => { });
        }
        return Buffer.concat(parts);
    }

    async _getNameList(objectClass, scope) {
        const names = [];
        let more = true;
        while (more) {
            const last = names[names.length - 1];
            const response = await this._request(tlv(0xa1, tlv(0xa0, tlv(0x80, [objectClass])), tlv(0xa1, scope),
                ...(last ? [tlv(0x82, text(last))] : [])), 0xa1);
            const page = parse(child(response, 0xa0).content).map(name => name.content.toString('latin1'));
            const moreFollows = child(response, 0x81);
            names.push(...page);
            more = page.length > 0 && page[page.length - 1] !== last && (!moreFollows || moreFollows.content[0] !== 0);
        }
        return names;
    }

    _request(service, responseTag) {
        return new Promise((resolve, reject) => {
            if (!this.connected) {
                return reject(new Error('not connected'));
            }
            this._waiting.push({ service, responseTag, resolve, reject });
            this._sendWaiting();
        });
    }

    _sendWaiting() {
        while (this.connected && this._waiting.length && this._pending.size < this.maxOutstanding) {
            const request = this._waiting.shift();
            const invokeId = this._invokeId = (this._invokeId + 1) % 0x7fffffff;
            const pdu = tlv(0xa0, tlv(0x02, berInteger(invokeId)), request.service);
            if (pdu.length > this.maxPduSize) {
                request.reject(new Error('request larger than the negotiated PDU size'));
                continue;
            }
            request.timer = setTimeout(() => this._close(new Error('request timeout')), this.options.timeout);
            this._pending.set(invokeId, request);
            this._sendMms(pdu);
        }
    }

    _settle(invokeId, action) {
        const request = this._pending.get(invokeId);
        if (request) {
            clearTimeout(request.timer);
            this._pending.delete(invokeId);
            action(request);
            this._sendWaiting();
        }
    }

    _sendConnectionRequest() {
        const { transport, localTransport } = this.options.selectors;
        const parameters = Buffer.from([0xc0, 0x01, 0x0d, 0xc1, localTransport.length, ...localTransport, 0xc2, transport.length, ...transport]);
        this._sendTpkt(Buffer.concat([Buffer.from([6 + parameters.length, 0xe0, 0, 0, 0, 1, 0]), parameters]));
    }

    _sendMms(pdu) {
        this._sendData(Buffer.concat([Buffer.from([1, 0, 1, 0]), tlv(0x61, tlv(0x30, tlv(0x02, [3]), tlv(0xa0, pdu)))]));
    }

    _sendData(data) {
        const size = this._tpduSize - 3;
        for (let offset = 0; offset < data.length; offset += size) {
            const last = offset + size >= data.length;
            this._sendTpkt(Buffer.concat([Buffer.from([2, 0xf0, last ? 0x80 : 0]), data.subarray(offset, offset + size)]));
        }
    }

    _sendTpkt(payload) {
        const size = payload.length + 4;
        if (this._socket && !this._socket.destroyed) {
            this._socket.write(Buffer.concat([Buffer.from([3, 0, size >> 8, size & 0xff]), payload]));
        }
    }

    _onData(chunk) {
        this._received = this._received.length ? Buffer.concat([this._received, chunk]) : chunk;
        try {
            while (this._received.length >= 4 && !this._closed) {
                const size = this._received.readUInt16BE(2);
                if (this._received[0] !== 3 || size < 7 || size > MAX_TPKT_SIZE) {
                    throw new Error('invalid TPKT header');
                }
                if (this._received.length < size) {
                    return;
                }
                const packet = this._received.subarray(4, size);
                this._received = this._received.subarray(size);
                this._onTpdu(packet);
            }
        } catch (err) {
            this._close(err);
        }
    }

    _onTpdu(tpdu) {
        const headerSize = tpdu[0] + 1;
        const code = tpdu[1] & 0xf0;
        if (code === 0xd0) {
            for (const parameter of parseSpdu(tpdu.subarray(7, headerSize))) {
                if (parameter.tag === 0xc0) {
                    this._tpduSize = Math.min(8192, 2 ** parameter.content[0]);
                }
            }
            this._sendData(connectSpdu(this.options.selectors));
        } else if (code === 0xf0) {
            this._segments.push(tpdu.subarray(headerSize));
            if (tpdu[2] & 0x80) {
                const data = Buffer.concat(this._segments);
                this._segments = [];
                this._onSession(data);
            }
        } else if (code === 0x80) {
            throw new Error('connection refused by the device (transport)');
        }
    }

    _onSession(data) {
        if (data[0] === 0x01) {             // give tokens and data transfer
            return this._onMms(presentationData(data.subarray(4)));
        }
        if (data[0] === 0x0e) {
            return this._onAccept(data);
        }
        const reason = { 0x0c: 'association refused by the device (session)', 0x19: 'association aborted by the device', 0x09: 'association released by the device' }[data[0]];
        throw new Error(reason || `unexpected session message ${data[0]}`);
    }

    _onAccept(data) {
        const user = child(parseSpdu(parseSpdu(data)[0].content), 0xc1);
        const presentation = user && parse(user.content)[0];
        const parameters = presentation && presentation.tag === 0x31 && child(parse(presentation.content), 0xa2);
        const values = parameters ? parse(parameters.content) : [];
        const userData = child(values, 0x61);
        if (!userData) {
            throw new Error('association refused by the device (presentation)');
        }
        const acse = presentationData(tlv(0x61, userData.content));
        const fields = parse(acse.content);
        const result = child(fields, 0xa2);
        if (acse.tag !== 0x61 || !result || parse(result.content)[0].content[0] !== 0) {
            throw new Error('association refused by the device (application)');
        }
        const external = parse(child(fields, 0xbe).content)[0];
        const initiate = parse(child(parse(external.content), 0xa0).content)[0];
        if (initiate.tag !== 0xa9) {
            throw new Error('MMS initiate refused by the device');
        }
        const negotiated = parse(initiate.content);
        const size = child(negotiated, 0x80);
        const outstanding = child(negotiated, 0x81);
        this.maxPduSize = Math.min(LOCAL_PDU_SIZE, size ? readInteger(size.content) : 8192);
        this.maxOutstanding = Math.max(1, outstanding ? readInteger(outstanding.content) : 1);
        this.connected = true;
        if (this._onAssociation) {
            this._onAssociation();
        }
    }

    _onMms({ tag, content }) {
        if (tag === 0xa1) {                 // confirmed response
            const [invoke, service] = parse(content);
            this._settle(readInteger(invoke.content), request => {
                try {
                    if (!service || service.tag !== request.responseTag) {
                        throw new Error('unexpected response');
                    }
                    request.resolve(parse(service.content));
                } catch (err) {
                    request.reject(err);
                }
            });
        } else if (tag === 0xa2) {          // confirmed error
            const fields = parse(content);
            const error = child(fields, 0xa2) && child(parse(child(fields, 0xa2).content), 0xa0);
            const code = error && parse(error.content)[0];
            this._settle(readInteger(child(fields, 0x80).content), request =>
                request.reject(new Error(`MMS error ${code ? `${code.tag & 0x1f}/${code.content[0]}` : ''}`.trim())));
        } else if (tag === 0xa3) {          // information report
            const report = child(parse(content), 0xa0);
            const [specification, results] = report ? parse(report.content) : [];
            const name = specification && specification.tag === 0xa1 && parse(specification.content)[0];
            if (name && name.tag === 0x80 && name.content.toString('latin1') === 'RPT' && results) {
                this.emit('report', parse(results.content).map(decodeAccessResult));
            } else if (specification && specification.tag === 0xa0 && results) {
                const listed = parse(parse(specification.content)[0].content)[0].content;
                if (parse(listed).some(({ tag, content }) => tag === 0x80 && content.toString('latin1') === 'LastApplError')) {
                    this.emit('command-error', decodeAccessResult(parse(results.content)[0]));
                }
            }
        } else if (tag === 0xa4) {          // reject
            const invoke = child(parse(content), 0x80);
            if (invoke) {
                this._settle(readInteger(invoke.content), request => request.reject(new Error('request rejected by the device')));
            }
        } else if (tag === 0x8c && this._onConclude) {
            this._onConclude();
        }
    }

    _close(err) {
        if (this._closed) {
            return;
        }
        this._closed = true;
        this.connected = false;
        if (this._socket) {
            this._socket.destroy();
        }
        const reason = err || new Error('connection closed');
        for (const request of [...this._pending.values(), ...this._waiting]) {
            clearTimeout(request.timer);
            request.reject(reason);
        }
        this._pending.clear();
        this._waiting = [];
        if (this._onAssociation) {
            this._onAssociation(reason);
        }
        this.emit('close', err);
    }
}

module.exports = { MmsClient, _test: { tlv, berInteger, readInteger, readUnsigned, parse, decodeData, encodeData, decodeType } };
