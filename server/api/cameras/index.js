/**
 * 'api/cameras': images of the cameras
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const authJwt = require('../jwt-helper');
var runtime;
var secureFnc;
var checkGroupsFnc;

const STATUS = { not_found: 404 };

// an open page asks for many images, they have a limit of their own and do not use that of the other requests
const IMAGE_PATH = /^\/api\/cameras\/[^/]+\/image$/;

function isAllowed(req) {
    if (!runtime.settings.secureEnabled || runtime.camerasMgr.isPublic()) {
        return true;
    }
    const permission = checkGroupsFnc(req);
    return !!req.apiKey || (!!req.isAuthenticated && !authJwt.isGuestUser(req.userId, req.userGroups) && permission !== null && permission !== undefined);
}

module.exports = {
    init: function (_runtime, _secureFnc, _checkGroupsFnc) {
        runtime = _runtime;
        secureFnc = _secureFnc;
        checkGroupsFnc = _checkGroupsFnc;
    },
    isImageRequest: req => req.method === 'GET' && IMAGE_PATH.test(req.path),
    app: function () {
        const camerasApp = express();
        const limiter = rateLimit({ windowMs: 5 * 60 * 1000, max: runtime.settings.camerasRateLimitMax || 6000 });

        // 403 and not 401: the client signs the user out with a 401
        const checkAllowed = function (req, res, next) {
            if (isAllowed(req)) {
                next();
            } else {
                res.status(403).json({ error: 'unauthorized_error', message: 'Unauthorized!' });
            }
        };

        /**
         * GET list of the cameras
         */
        camerasApp.get('/api/cameras', secureFnc, checkAllowed, function (req, res) {
            res.json(runtime.camerasMgr.getCameras());
        });

        /**
         * GET current image of a camera
         */
        camerasApp.get('/api/cameras/:id/image', limiter, secureFnc, checkAllowed, async function (req, res) {
            try {
                const image = await runtime.camerasMgr.getImage(req.params.id);
                res.set({ 'Content-Type': image.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).send(image.data);
            } catch (err) {
                res.status(STATUS[err.code] || 503).json({ error: err.code || 'unavailable', message: 'camera not available' });
            }
        });

        /**
         * POST test of settings not saved yet
         */
        camerasApp.post('/api/cameras/test', secureFnc, async function (req, res) {
            const permission = checkGroupsFnc(req);
            if (!authJwt.haveAdminPermission(permission)) {
                res.status(403).json({ error: 'unauthorized_error', message: 'Unauthorized!' });
                runtime.logger.error('api post cameras test: Unauthorized');
                return;
            }
            try {
                const saved = runtime.settings.cameras || {};
                const settings = { ...req.body.params };
                settings.password = settings.password || saved.password;
                res.json(await runtime.camerasMgr.test(settings));
            } catch (err) {
                res.status(400).json({ error: 'error', message: err.message });
                runtime.logger.error('api post cameras test: ' + err.message);
            }
        });

        return camerasApp;
    }
}
