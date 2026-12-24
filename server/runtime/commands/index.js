/**
 * Commands to the devices: the only way from the API to the 'operate' of a driver. The rules are here, the driver only communicates.
 * - a command is sent only if it is in the list of the device: property.commands, empty by default
 * - breakers, switches and their automation are never operated, even if they are in the list
 * - one command at a time for each device, and none is repeated
 * Each request is kept with the user and the result in the application data: commands.jsonl
 */

'use strict';

const fs = require('fs');
const { join } = require('path');

const COMMANDS_FILE = 'commands.jsonl';     // one request per line
const SWITCH_REGEX = /(CSWI|XCBR|XSWI|CILO|CPOW|RREC)\d*[.$]/i;     // logical nodes of IEC 61850

function CommandsManager(_runtime) {
    const runtime = _runtime;
    const logger = _runtime.logger;
    const busy = new Set();

    /**
     * @param {*} request { device: name, command, user }
     * @returns { device, command, user, time, ok, error }
     */
    this.send = async function (request) {
        const entry = { device: String(request.device || ''), command: String(request.command || '').trim(), user: String(request.user || ''), time: Date.now(), ok: false };
        try {
            _check(entry);
            busy.add(entry.device);
            try {
                await runtime.devices.operateDevice(entry.device, entry.command, `FUXA:${entry.user}`);
                entry.ok = true;
            } finally {
                busy.delete(entry.device);
            }
            logger.info(`command ${entry.command} sent to '${entry.device}' by ${entry.user}`, true);
        } catch (err) {
            entry.error = err.message || String(err);
            logger.warn(`command ${entry.command} to '${entry.device}' by ${entry.user} not done: ${entry.error}`);
        }
        _write(entry);
        return entry;
    }

    /**
     * Last requests of a device, also those refused, the last one first
     */
    this.getCommands = function (device, count = 100) {
        const file = join(runtime.settings.workDir, COMMANDS_FILE);
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
        return lines.flatMap(line => {
            try {
                return [JSON.parse(line)];
            } catch (err) {
                return [];      // a line cut by a power failure
            }
        }).filter(entry => !device || entry.device === device).slice(-count).reverse();
    }

    function _check({ device, command }) {
        const found = runtime.project.getDevice(device);
        if (!found) {
            throw new Error('device not found');
        }
        const allowed = String((found.property && found.property.commands) || '').split(/[\s,;]+/).filter(Boolean);
        if (!allowed.includes(command)) {
            throw new Error('command not allowed for this device');
        }
        if (SWITCH_REGEX.test(command)) {
            throw new Error('breakers and switches are never operated');
        }
        if (busy.has(device)) {
            throw new Error('another command is being sent');
        }
    }

    function _write(entry) {
        try {
            const file = join(runtime.settings.workDir, COMMANDS_FILE);
            const cut = fs.existsSync(file) && !fs.readFileSync(file, 'utf8').endsWith('\n');
            fs.appendFileSync(file, `${cut ? '\n' : ''}${JSON.stringify(entry)}\n`);
        } catch (err) {
            logger.error(`command not written: ${err.message}`);
        }
    }
}

module.exports = {
    create: function (runtime) {
        return new CommandsManager(runtime);
    }
}
