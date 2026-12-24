/**
 * COMTRADE disturbance records (IEEE C37.111 1991, 1999 and 2013): configuration (.cfg) and data (.dat) files,
 * data as ASCII, BINARY, BINARY32 or FLOAT32.
 */

'use strict';

const FORMATS = { BINARY: { size: 2, read: 'readInt16LE' }, BINARY32: { size: 4, read: 'readInt32LE' }, FLOAT32: { size: 4, read: 'readFloatLE' } };

/**
 * Time stamp dd/mm/yyyy,hh:mm:ss.ssssss (mm/dd/yy in 1991) in milliseconds: the file has no time zone
 */
function parseTime(line, { month1st, localTime }) {
    const match = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s*,\s*(\d{1,2}):(\d{2}):(\d{2})(\.\d+)?/.exec(line || '');
    if (!match) {
        return null;
    }
    const [, first, second, yearText, hour, minute, seconds, fraction] = match;
    const [day, month] = month1st ? [second, first] : [first, second];
    const year = Number(yearText) + (yearText.length > 2 ? 0 : yearText < 70 ? 2000 : 1900);
    const parts = [year, month - 1, Number(day), Number(hour), Number(minute), Number(seconds)];
    return (localTime ? new Date(...parts).getTime() : Date.UTC(...parts)) + Math.round(Number(fraction || 0) * 1000);
}

function parseConfiguration(content, { localTime } = {}) {
    const lines = content.toString('latin1').split(/\r?\n/);
    const fields = index => (lines[index] || '').split(',').map(field => field.trim());
    const [station, device, revision] = fields(0);
    const counts = fields(1);
    const [analogCount, digitalCount] = [parseInt(counts[1], 10), parseInt(counts[2], 10)];
    if (!(analogCount >= 0) || !(digitalCount >= 0) || lines.length < analogCount + digitalCount + 7) {
        throw new Error('invalid COMTRADE configuration');
    }
    let line = 2;
    const analogs = Array.from({ length: analogCount }, () => {
        const [, name, phase, , unit, a, b, , , , primary, secondary, side] = fields(line++);
        const ratio = Number(primary) / Number(secondary);
        return { name, phase, unit, a: Number(a), b: Number(b), ratio: /^s/i.test(side || '') && ratio > 0 && Number.isFinite(ratio) ? ratio : 1 };
    });
    const digitals = Array.from({ length: digitalCount }, () => ({ name: fields(line++)[1] }));
    const frequency = Number(fields(line++)[0]);
    const rateCount = Math.max(1, parseInt(fields(line++)[0], 10) || 0);        // 0 rates: one line, the times are in the data
    const rates = Array.from({ length: rateCount }, () => {
        const [rate, last] = fields(line++).map(Number);
        return { rate, last };
    });
    const options = { month1st: !revision || revision === '1991', localTime };
    const start = parseTime(lines[line++], options);
    const trigger = parseTime(lines[line++], options);
    const format = fields(line++)[0].toUpperCase();
    const multiplier = Number(fields(line)[0]) || 1;
    if (start === null || trigger === null || (format !== 'ASCII' && !FORMATS[format]) || !(rates[rateCount - 1].last > 0)) {
        throw new Error('invalid COMTRADE configuration');
    }
    return { station, device, analogs, digitals, frequency, rates, start, trigger, format, multiplier, samples: rates[rateCount - 1].last };
}

/**
 * Milliseconds of each sample from the first one: the sampling rate, or the time in the data without it
 */
function sampleTimes({ rates, multiplier }, stamps) {
    if (!rates[0].rate) {
        return stamps.map(stamp => (stamp - stamps[0]) * multiplier / 1000);
    }
    let segment = 0;
    let time = 0;
    return stamps.map((_, index) => {
        if (index) {
            while (segment < rates.length - 1 && index >= rates[segment].last) {
                segment++;
            }
            time += 1000 / rates[segment].rate;
        }
        return time;
    });
}

/**
 * Record { station, start, trigger, rate, times (ms from the trigger), analogs: [{ name, unit, values }], digitals: [{ name, values }] },
 * analog values are primary values
 */
function parseRecord(configuration, data, options) {
    const config = parseConfiguration(configuration, options);
    const { analogs, digitals, format, samples } = config;
    const stamps = [];
    const raw = analogs.map(() => []);
    const states = digitals.map(() => []);
    if (format === 'ASCII') {
        for (const line of data.toString('latin1').split(/\r?\n/).filter(text => text.trim()).slice(0, samples)) {
            const values = line.split(',').map(Number);
            stamps.push(values[1]);
            raw.forEach((list, index) => list.push(values[2 + index]));
            states.forEach((list, index) => list.push(values[2 + analogs.length + index] ? 1 : 0));
        }
    } else {
        const { size, read } = FORMATS[format];
        const statesOffset = 8 + analogs.length * size;
        const recordSize = statesOffset + Math.ceil(digitals.length / 16) * 2;
        for (let offset = 0; offset + recordSize <= data.length && stamps.length < samples; offset += recordSize) {
            stamps.push(data.readUInt32LE(offset + 4));
            raw.forEach((list, index) => list.push(data[read](offset + 8 + index * size)));
            states.forEach((list, index) => list.push((data[offset + statesOffset + (index >> 3)] >> (index & 7)) & 1));
        }
    }
    if (stamps.length < samples) {
        throw new Error(`incomplete COMTRADE data: ${stamps.length} of ${samples} samples`);
    }
    const before = config.trigger - config.start;
    return {
        station: config.station,
        start: config.start,
        trigger: config.trigger,
        rate: config.rates[0].rate || null,
        frequency: config.frequency,
        times: sampleTimes(config, stamps).map(time => time - before),
        analogs: analogs.map(({ name, phase, unit, a, b, ratio }, index) => ({ name, phase, unit, values: raw[index].map(value => (value * a + b) * ratio) })),
        digitals: digitals.map(({ name }, index) => ({ name, values: states[index] }))
    };
}

/**
 * Short description of a record: peak of the analog channels and digital channels that were on
 */
function summarize({ station, trigger, rate, times, analogs, digitals }) {
    return {
        station,
        time: trigger,
        duration: Math.round(times.length > 1 ? (times[times.length - 1] - times[0]) * times.length / (times.length - 1) : 0),
        rate,
        peaks: analogs.map(({ name, unit, values }) => ({ name, unit, peak: values.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0) })),
        active: digitals.filter(({ values }) => values.some(Boolean)).map(({ name }) => name)
    };
}

module.exports = { parseRecord, summarize };
