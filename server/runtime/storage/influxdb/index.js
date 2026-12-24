/**
 * Module to manage the DAQ with influxdb
 */

"use strict";

var utils = require('../../utils');
const influx = require('influx');
const { URL } = require('url');
var { InfluxDB, Point, flux } = require('@influxdata/influxdb-client');

const VERSION_18_FLUX = '1.8-flux';
const VERSION_20 = '2.0';

function escapeInfluxIdentifier(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Keep the samples in memory and retry while the database is unreachable
const WRITE_RETRY_OPTIONS = {
    maxRetries: 1000000,
    maxRetryTime: 24 * 60 * 60 * 1000,
    maxRetryDelay: 30000,
    maxBufferLines: 300000
};

// Longer ranges are returned as averages, with a limited number of points
const RAW_RANGE_MS = 25 * 60 * 60 * 1000;
const MAX_POINTS = 4000;

function getDownsampling(rangeMs) {
    if (rangeMs <= RAW_RANGE_MS) {
        return '';
    }
    const every = Math.ceil(rangeMs / 1000 / MAX_POINTS);
    return ` |> toFloat() |> aggregateWindow(every: ${every}s, fn: mean, createEmpty: false)`;
}

function Influx(_settings, _log, _currentStorate) {

    var settings = _settings;               // Application settings
    var logger = _log;                      // Application logger
    var currentStorage = _currentStorate    // Database to set the last value (current)
    var status = InfluxDBStatusEnum.CLOSE;


    var influxError = { error: null, timestamp: 0 };
    var influxdbVersion = VERSION_20;
    var client = null;
    var clientOptions = null
    var writeApi = null
    var queryApi = null

    this.init = function () {

        if (settings.daqstore.type === 'influxDB18') {
            influxdbVersion = VERSION_18_FLUX;
        }
        if (settings.daqstore.credentials && influxdbVersion === VERSION_20) {
            const token = settings.daqstore.credentials.token;
            clientOptions = {
                url: settings.daqstore.url,
                // rejectUnauthorized: n.rejectUnauthorized,
                token
            }
            try {
                client = new InfluxDB(clientOptions);
                writeApi = client.getWriteApi(settings.daqstore.organization, settings.daqstore.bucket, 'ms', WRITE_RETRY_OPTIONS);
                queryApi = client.getQueryApi(settings.daqstore.organization);
                status = InfluxDBStatusEnum.OPEN;
            } catch (error) {
                logger.error('influxdb-init failed! ' + error.message);
            }
        } else if (influxdbVersion === VERSION_18_FLUX) {
            try {
                const parsedUrl = new URL(settings.daqstore.url);
                const host = parsedUrl.hostname;
                const [protocol] = parsedUrl.protocol.split(':');
                clientOptions = {
                    host: host,
                    port: parsedUrl.port || 8086,
                    protocol: protocol || 'http',
                    database: settings.daqstore.database,
                    username: settings.daqstore.credentials.username,
                    password: settings.daqstore.credentials.password,
                }
            } catch (error) {
                logger.error(`influxdb-init failed! ${error}`);
                return;
            }
            client = new influx.InfluxDB(clientOptions);
            status = InfluxDBStatusEnum.OPEN;
        }
    }

    this.close = function () {
        try {
            status = InfluxDBStatusEnum.CLOSE;
            // The v2 writer owns the buffers and retry timers; neither client
            // exposes close(). The 1.x client has no writer to release.
            return Promise.resolve(writeApi ? writeApi.close() : undefined).then(() => {
                logger.info('influxdb-close FINISHED');
            })
            .catch((e) => {
                logger.error(`influxdb-close failed! ${e}`);
            });
        } catch (error) {
            logger.error(`influxdb-close failed! ${error}`);
        }
    }

    this.setCall = function (_fncGetProp) {
        fncGetTagProp = _fncGetProp;
        return this.addDaqValues;
    }
    var fncGetTagProp = null;

    this.addDaqValue = function (tagId, tagValue) {
        logger.error('influxdb-addDaqValue Not supported!');
    }

    this.addDaqValues = function (tagsValues, deviceName, deviceId) {
        var dataToWrite = [];
        var dataToRestore = [];
        for (var tagid in tagsValues) {
            let tag = tagsValues[tagid];
            if (tag.daq && !(utils.isNullOrUndefined(tag.value) || Number.isNaN(tag.value))) {
                if (tag.daq.restored) {
                    dataToRestore.push({id: tag.id, deviceId: deviceId, value: tag.value});
                }
                if (!tag.daq.enabled) {
                    continue;
                }
            }
            // a tag without a usable value must not make the whole batch fail
            if (!tag.daq?.enabled || utils.isNullOrUndefined(tag.value) || tag.value === '' || Number.isNaN(tag.value)) {
                continue;
            }
            if (influxdbVersion !== VERSION_18_FLUX && !utils.isBoolean(tag.value) && !Number.isFinite(Number(tag.value))) {
                continue;
            }
            if (influxdbVersion === VERSION_18_FLUX) {
                const tags = {
                    id: tag.id
                };
                const tagName = utils.getTagName(tag);
                if (tagName) {
                    tags.name = tagName;
                }
                if (tag.type) {
                    tags.type = tag.type;
                }
                if (deviceName) {
                    tags.device = deviceName;
                }
                const fields = {
                    value: utils.isBoolean(tag.value) ? tag.value * 1 : tag.value
                };
                dataToWrite.push({
                    measurement: tag.id,
                    tags,
                    fields,
                    timestamp: getSampleTime(tag.timestamp, tag.exactTime)
                });
            } else {
                const point = new Point(tag.id)
                    .tag('id', tag.id)
                    .tag('name', utils.getTagName(tag))
                    .tag('type', tag.type)
                    .timestamp(getSampleTime(tag.timestamp, tag.exactTime));
                if (deviceName) {
                    point.tag('device', deviceName);
                }
                if (utils.isBoolean(tag.value)) {
                    point.booleanField('value', tag.value);
                } else {
                    point.floatField('value', tag.value)
                }
                dataToWrite.push(point);
            }
        }
        if (dataToWrite.length) {
            writePoints(dataToWrite);
        }
        if (dataToRestore.length && currentStorage) {
            currentStorage.setValues(dataToRestore);
        }
    }

    this.getDaqMap = function (tagid) {
        var dummy = {};
        dummy[tagid] = true;
        return dummy;
    }

    this.getDaqValue = function (tagid, fromts, tots) {
        return new Promise(function (resolve, reject) {
            try {
                if (influxdbVersion === VERSION_18_FLUX) {
                    fromts *= 1000000;
                    tots *= 1000000;
                    const measurement = escapeInfluxIdentifier(tagid);
                    const query = `SELECT * FROM "${measurement}" WHERE time >= ${Number(fromts)} AND time <= ${Number(tots)}`;
                    client.query(query).then((result) => {
                        resolve(result.map(row => {
                            return {
                                dt: new Date(row.time).getTime(),
                                value: row.value
                            }
                        }));
                    })
                    .catch((error) => {
                        logger.error(`influxdb-getDaqValue failed! ${error}`);
                        reject(error);
                    });
                } else {
                    const query = flux`from(bucket: ${settings.daqstore.bucket}) |> range(start: ${new Date(fromts)}, stop: ${new Date(tots)}) |> filter(fn: (r) => r._measurement == ${String(tagid)} and r._field == "value")`.toString() + getDownsampling(tots - fromts);
                    var result = [];
                    queryApi.queryRows(query, {
                        next(row, tableMeta) {
                            const o = tableMeta.toObject(row);
                            result.push({ dt: new Date(o._time).getTime(), value: o._value });
                        },
                        error(error) {
                            logger.error(`influxdb-getDaqValue failed! ${error}`);
                            reject(error);
                        },
                        complete() {
                            resolve(result.sort((a, b) => a.dt - b.dt));
                        }
                    });
                }

            } catch (error) {
                logger.error(`influxdb-getDaqValue failed! ${error}`);
                reject(error);
            }
        });
    }

    // Whole seconds compress much better: about half the disk space for periodic samples
    // The time of an event given by the device (exactTime) is kept
    function getSampleTime(timestamp, exactTime) {
        const time = new Date(timestamp ?? Date.now()).getTime();
        return new Date(settings.daqstore.roundToSeconds && !exactTime ? Math.round(time / 1000) * 1000 : time);
    }

    function writePoints(points) {
        try {
            if (influxdbVersion === VERSION_18_FLUX) {
                client.writePoints(points)
                .catch((error) => {
                    logger.error(`influxdb-writePoints failed! ${error}`);
                });
            } else {
                writeApi.writePoints(points);
                writeApi.flush(true).then(() => {
                    // reset last error ;
                }).catch(err => {
                    logger.error(`influxdb-writePoints error! ${err}`);
                    setError(err);
                });
            }
        } catch (error) {
            logger.error(`influxdb-writePoints failed! ${error}`);
        }
    }

    function setError(error) {
        influxError.error = error;
        influxError.timestamp = new Date().getTime();
    }

    this.init();
}


module.exports = {
    create: function (data, logger, currentStorate) {
        return new Influx(data, logger, currentStorate);
    }
};

var InfluxDBStatusEnum = {
    OPEN: 'open',
    CLOSE: 'close',
}
