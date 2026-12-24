/**
 *  Module to manage the alarms in a database
 *  Table: 'alarms', 'chronicle'
 */

'use strict';

const fs = require('fs');
const path = require('path');
var sqlite3 = require('sqlite3').verbose();

var settings        // Application settings
var logger;         // Application logger
var db_alarms;      // Database of alarms

function _run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db_alarms.run(sql, params, function (err) {
            if (err) {
                reject(err);
            } else {
                resolve(this);
            }
        });
    });
}

/**
 * Init and bind the database resource
 * @param {*} _settings 
 * @param {*} _log 
 */
function init(_settings, _log) {
    settings = _settings;
    logger = _log;

    return _bind();
}

/**
 * Bind the database resource by create the table if not exist
 */
function _bind() {
    return new Promise(function (resolve, reject) {
        var dbfile = path.join(settings.workDir, 'alarms.fuxap.db');
        var dbfileExist = fs.existsSync(dbfile);

        db_alarms = new sqlite3.Database(dbfile, function (err) {
            if (err) {
                logger.error('alarmsstorage.failed-to-bind: ' + err);
                reject();
            }
            logger.info('alarmsstorage.connected-to ' + dbfile + ' database.', true);
        });
        // prepare query
        var sql = "CREATE TABLE if not exists alarms (nametype TEXT PRIMARY KEY, type TEXT, status TEXT, ontime INTEGER, offtime INTEGER, acktime INTEGER);";
        sql += "CREATE TABLE if not exists chronicle (Sn INTEGER, nametype TEXT, type TEXT, status TEXT, text TEXT, grp TEXT, ontime INTEGER, offtime INTEGER, acktime INTEGER, userack TEXT, value TEXT, PRIMARY KEY(Sn AUTOINCREMENT));";
        db_alarms.exec(sql, function (err) {
            if (err) {
                logger.error('alarmsstorage.failed-to-bind: ' + err);
                reject();
            } else {
                _ensureColumn('chronicle', 'value', 'TEXT').then(() => {
                    resolve(dbfileExist);
                }).catch(reject);
            }
        });
    });
}

function _ensureColumn(table, column, definition) {
    return new Promise((resolve, reject) => {
        db_alarms.all(`PRAGMA table_info(${table})`, function (err, rows) {
            if (err) {
                reject(err);
                return;
            }
            if (rows.some(row => row.name === column)) {
                resolve();
                return;
            }
            db_alarms.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`, function (alterErr) {
                if (alterErr) {
                    reject(alterErr);
                } else {
                    resolve();
                }
            });
        });
    });
}

/**
 * Clear all Alarms from table
 */
function clearAlarms(all) {
    return new Promise(function (resolve, reject) {
        var sql = "DELETE FROM alarms;";
        if (all) {
            sql += "DELETE FROM chronicle;";
        }
        db_alarms.exec(sql, function (err, rows) {
            if (err) {
                reject(err);
            } else {
                resolve(rows);
            }
        });
    });
}

/**
 * Clear Alarms history
 */
function clearAlarmsHistory(dtlimit) {
    return new Promise(function (resolve, reject) {
        var sql = "DELETE FROM chronicle WHERE ontime < ?;";
        db_alarms.all(sql, [dtlimit.getTime()], function (err, rows) {
            if (err) {
                reject(err);
            } else {
                resolve(rows);
            }
        });
    });
}

/**
 * Return the Alarms list
 */
function getAlarms() {
    return new Promise(function (resolve, reject) {
        if (!db_alarms) {
            reject(false);
        } else {
            var sql = "SELECT * FROM alarms";
            db_alarms.all(sql, function (err, rows) {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        }
    });
}

/**
 * Return the Alarms list with the acknowledge user and the value, that are only in the history
 */
function getActiveAlarms() {
    return new Promise(function (resolve, reject) {
        if (!db_alarms) {
            reject(false);
        } else {
            const history = column => `(SELECT c.${column} FROM chronicle c WHERE c.ontime = a.ontime AND c.nametype = a.nametype) AS ${column}`;
            db_alarms.all(`SELECT a.*, ${history('userack')}, ${history('value')} FROM alarms a`, function (err, rows) {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        }
    });
}

/**
 * Return the Alarms history
 */
 function getAlarmsHistory(from, to) {
    return new Promise(function (resolve, reject) {
        if (!db_alarms) {
            reject(false);
        } else {
            var start = from || 0;
            var end = (to || to === 0) ? to : Number.MAX_SAFE_INTEGER;
            var sql = "SELECT * FROM chronicle WHERE ontime BETWEEN ? and ? ORDER BY ontime DESC";
            db_alarms.all(sql, [start, end], function (err, rows) {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        }
    });
}

/**
 * The check of the alarms and the acknowledges write at any time: one transaction after the other, never one inside the other
 */
let writing = Promise.resolve();
function _queue(write) {
    const result = writing.then(write);
    writing = result.catch(() => { });
    return result;
}

/**
 * Set alarm value in database
 */
function setAlarms(alarms) {
    // the alarms can change while they wait for their turn
    const rows = (alarms || []).map(alr => ({
        id: alr.getId(), type: alr.type, status: alr.status || '', text: alr.subproperty.text, grp: alr.subproperty.group || '',
        ontime: alr.ontime, offtime: alr.offtime, acktime: alr.acktime, userack: alr.userack || '', value: alr.value, toremove: alr.toremove
    }));
    if (!rows.length) {
        return Promise.resolve();
    }
    return _queue(async () => {
        try {
            await _run('BEGIN TRANSACTION');
            for (const row of rows) {
                await _run(
                    "INSERT OR REPLACE INTO alarms (nametype, type, status, ontime, offtime, acktime) VALUES(?, ?, ?, ?, ?, ?)",
                    [row.id, row.type, row.status, row.ontime, row.offtime, row.acktime]
                );
                await _run(
                    "INSERT OR REPLACE INTO chronicle (Sn, nametype, type, status, text, grp, ontime, offtime, acktime, userack, value) VALUES ((SELECT Sn from chronicle WHERE ontime = ? AND nametype = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [row.ontime, row.id, row.id, row.type, row.status, row.text, row.grp, row.ontime, row.offtime, row.acktime, row.userack, row.value]
                );
                if (row.toremove) {
                    await _run("DELETE FROM alarms WHERE nametype = ?", [row.id]);
                }
            }
            await _run('COMMIT');
        } catch (err) {
            try {
                await _run('ROLLBACK');
            } catch (_) {}
            logger.error('alarmsstorage.failed-to-set: ' + err);
            throw err;
        }
    });
}

/**
 * Remove the alarms with these ids (nametype), the history stays
 */
function removeAlarms(ids) {
    return _queue(async () => {
        for (const id of ids) {
            await _run("DELETE FROM alarms WHERE nametype = ?", [id]);
        }
    });
}

/**
 * Remove alarm from database
 */
function removeAlarm(alarm) {
    return new Promise(function (resolve, reject) {
        // prepare query
        var sql = "DELETE FROM alarms WHERE nametype = ?";
        _run(sql, [alarm.getId()]).then(function () {
            resolve();
        }).catch(function (err) {
            logger.error('alarmsstorage.failed-to-remove: ' + err);
            reject();
        });
    });
}

/**
 * Close the database
 */
function close() {
    if (!db_alarms) return Promise.resolve();

    const db = db_alarms;
    db_alarms = null;
    return new Promise((resolve, reject) => {
        db.close(err => err ? reject(err) : resolve());
    });
}

module.exports = {
    init: init,
    close: close,
    getAlarms: getAlarms,
    getActiveAlarms: getActiveAlarms,
    getAlarmsHistory: getAlarmsHistory,
    setAlarms: setAlarms,
    clearAlarms: clearAlarms,
    clearAlarmsHistory: clearAlarmsHistory,
    removeAlarm: removeAlarm,
    removeAlarms: removeAlarms
};
