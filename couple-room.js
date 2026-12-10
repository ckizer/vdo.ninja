(function () {
  "use strict";

  var params = new URLSearchParams(window.location.search);
  if (!params.has("coupleroom")) return;

  var PROTOCOL_VERSION = 1;
  var ADAPTER_VERSION = "1.10.0";
  var PREFIX = "__COUPLE_ROOM_EVENT__:";
  var nonce = params.get("coupleroomnonce") || "";
  var opaqueParent = params.get("coupleroomopaque") === "1";
  var expectedParentOrigin = decodeURIComponent(params.get("iframetarget") || "");
  var localDisplayName = String(params.get("label") || "You").trim().slice(0, 120) || "You";
  var targetOrigin = opaqueParent ? "*" : expectedParentOrigin;
  var revision = 0;
  var framePending = false;
  var hangupSent = false;
  var lastStateSignature = "";
  var originalGetChatMessage = window.getChatMessage;
  var originalUpdateUserList = window.updateUserList;
  var originalPostLoudnessToIframe = window.postLoudnessToIframe;
  var tileIds = new WeakMap();
  var tileMetadata = new WeakMap();
  var tileTrackIds = new WeakMap();
  var tileMotions = new WeakMap();
  var tileIdSequence = 0;
  var hoveredTileId = null;
  var spaceDragPressed = false;
  var optionCropPressed = false;
  var localAudioMuted = params.has("mute") || params.has("muted") || params.has("m");
  var voiceCapture = null;
  var voiceModule = null;
  var voiceCommandRevision = 0;
  var audioDestinationRequest = null;
  var lastRaisedHand = null;
  var remoteRaisedHandsByUuid = {};
  var remoteRaisedHandsByStreamId = {};

  document.documentElement.classList.add("couple-room");

  function reportHoveredTile(tileId) {
    if (hoveredTileId === tileId) return;
    hoveredTileId = tileId;
    post("tile.hover", { tileId: tileId });
  }

  function setSpaceDragCursor(pressed) {
    document.documentElement.classList.toggle("couple-room-space-drag", pressed);
  }

  function reportSpaceDrag(pressed) {
    setSpaceDragCursor(pressed);
    if (spaceDragPressed === pressed) return;
    spaceDragPressed = pressed;
    post("tile.space", { pressed: pressed });
  }

  function reportOptionCrop(pressed) {
    if (optionCropPressed === pressed) return;
    optionCropPressed = pressed;
    post("tile.option", { pressed: pressed });
  }

  document.addEventListener("pointermove", function (event) {
    var target = event.target;
    var container = target && typeof target.closest === "function"
      ? target.closest(".container_holder_video")
      : null;
    reportHoveredTile(container && container.dataset.coupleRoomTileId || null);
  }, { passive: true });
  document.addEventListener("pointerleave", function () {
    reportHoveredTile(null);
  });
  document.addEventListener("keydown", function (event) {
    if (event.code !== "Space") return;
    var target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    reportSpaceDrag(true);
  }, true);
  document.addEventListener("keyup", function (event) {
    if (event.code !== "Space") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    reportSpaceDrag(false);
  }, true);
  document.addEventListener("keydown", function (event) {
    if (event.key === "Alt" || event.code === "AltLeft" || event.code === "AltRight") {
      reportOptionCrop(true);
    }
  }, true);
  document.addEventListener("keyup", function (event) {
    if (event.key === "Alt" || event.code === "AltLeft" || event.code === "AltRight" || !event.altKey) {
      reportOptionCrop(false);
    }
  }, true);
  window.addEventListener("blur", function () {
    reportHoveredTile(null);
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") reportOptionCrop(false);
  });

  function id() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }

  function envelope(type, payload, replyTo) {
    return {
      source: "couple-room-vdo",
      protocolVersion: PROTOCOL_VERSION,
      type: type,
      id: id(),
      replyTo: replyTo,
      sentAt: Date.now(),
      nonce: nonce,
      payload: payload
    };
  }

  function post(type, payload, replyTo) {
    if (window.parent === window || !targetOrigin) return;
    try {
      window.parent.postMessage(envelope(type, payload, replyTo), targetOrigin);
    } catch (error) {
      if (opaqueParent) window.parent.postMessage(envelope(type, payload, replyTo), "*");
    }
  }

  function isTrustedParent(event) {
    if (event.source !== window.parent || !nonce) return false;
    if (opaqueParent) return true;
    return Boolean(expectedParentOrigin) && event.origin === expectedParentOrigin;
  }

  function isEnvelope(value) {
    return value
      && typeof value === "object"
      && value.source === "couple-room-shell"
      && value.protocolVersion === PROTOCOL_VERSION
      && typeof value.type === "string"
      && typeof value.id === "string"
      && value.nonce === nonce;
  }

  var allowedRawKeys = {
    mute: true,
    mic: true,
    camera: true,
    speaker: true,
    volume: true,
    bitrate: true,
    audiobitrate: true,
    reload: true,
    close: true,
    toggleSettings: true,
    getStats: true,
    getDetailedState: true,
    getStreamIDs: true,
    getDeviceList: true,
    getMediaSettings: true,
    changeVideoDevice: true,
    changeVideoDeviceId: true,
    changeAudioDevice: true,
    changeAudioDeviceId: true,
    target: true,
    action: true,
    value: true,
    sendChat: true,
    sendData: true,
    type: true,
    UUID: true,
    streamID: true,
    cib: true
  };

  function allowedCommand(command) {
    if (!command || typeof command !== "object" || Array.isArray(command)) return false;
    var keys = Object.keys(command);
    if (!keys.length || keys.some(function (key) { return !allowedRawKeys[key]; })) return false;
    if (command.action && ["togglescreenshare", "coupleRoomWallpaper", "coupleRoomLayout", "coupleRoomSpaceDrag", "coupleRoomAudioDestination", "coupleRoomRaiseHand"].indexOf(command.action) === -1) return false;
    if (command.sendChat && (typeof command.sendChat !== "string" || command.sendChat.length > 4096)) return false;
    if (command.action === "coupleRoomLayout" && !validLayoutValue(command.value)) return false;
    if (command.action === "coupleRoomSpaceDrag" && typeof command.value !== "boolean") return false;
    if (command.action === "coupleRoomAudioDestination" && !validAudioDestinationValue(command.value)) return false;
    if (command.action === "coupleRoomRaiseHand" && typeof command.value !== "boolean") return false;
    return true;
  }

  function validAudioDestinationValue(value) {
    return value
      && typeof value === "object"
      && typeof value.requestId === "string"
      && value.requestId.length > 0
      && value.requestId.length <= 180
      && typeof value.deviceId === "string"
      && value.deviceId.length > 0
      && value.deviceId.length <= 512;
  }

  function validLayoutValue(value) {
    if (!value || typeof value !== "object" || ["auto", "custom"].indexOf(value.mode) === -1) return false;
    if (typeof value.immediate !== "undefined" && typeof value.immediate !== "boolean") return false;
    if (!Array.isArray(value.placements) || value.placements.length > 30) return false;
    return value.placements.every(function (placement) {
      if (!placement || typeof placement !== "object") return false;
      if (typeof placement.tileId !== "string" || !placement.tileId || placement.tileId.length > 180) return false;
      if (!placement.bounds || typeof placement.bounds !== "object") return false;
      var values = [
        placement.bounds.x,
        placement.bounds.y,
        placement.bounds.width,
        placement.bounds.height
      ];
      if (!values.every(function (number) { return Number.isFinite(number); })) return false;
      if (["cover", "contain"].indexOf(placement.fit) === -1) return false;
      if (!validCropInsets(placement.crop)) return false;
      if (!validPlacementBounds(placement.bounds, placement.crop)) return false;
      return Number.isFinite(placement.zIndex) && placement.zIndex >= 0 && placement.zIndex <= 100;
    });
  }

  function validCropInsets(crop) {
    if (typeof crop === "undefined") return true;
    if (!crop || typeof crop !== "object" || Array.isArray(crop)) return false;
    var keys = ["top", "right", "bottom", "left"];
    if (!keys.every(function (key) {
      return Number.isFinite(crop[key]) && crop[key] >= 0 && crop[key] <= 1;
    })) return false;
    return crop.left + crop.right < 1 && crop.top + crop.bottom < 1;
  }

  function validPlacementBounds(bounds, crop) {
    if (!crop) {
      var uncroppedEpsilon = 0.000001;
      return bounds.x >= -uncroppedEpsilon
        && bounds.y >= -uncroppedEpsilon
        && bounds.width >= 0
        && bounds.height >= 0
        && bounds.x + bounds.width <= 1 + uncroppedEpsilon
        && bounds.y + bounds.height <= 1 + uncroppedEpsilon;
    }
    if (
      bounds.x < -32
      || bounds.y < -32
      || bounds.x > 1
      || bounds.y > 1
      || bounds.width <= 0
      || bounds.height <= 0
      || bounds.width > 32
      || bounds.height > 32
    ) return false;
    var visibleX = bounds.x + bounds.width * crop.left;
    var visibleY = bounds.y + bounds.height * crop.top;
    var visibleWidth = bounds.width * (1 - crop.left - crop.right);
    var visibleHeight = bounds.height * (1 - crop.top - crop.bottom);
    var epsilon = 0.000001;
    return visibleX >= -epsilon
      && visibleY >= -epsilon
      && visibleWidth > 0
      && visibleHeight > 0
      && visibleX + visibleWidth <= 1 + epsilon
      && visibleY + visibleHeight <= 1 + epsilon;
  }

  function executeCommand(command, event) {
    if (!allowedCommand(command)) {
      post("command.rejected", { reason: "forbidden-command" });
      return;
    }
    if (command.action === "coupleRoomLayout") {
      setLayout(command.value);
      return;
    }
    if (command.action === "coupleRoomSpaceDrag") {
      setSpaceDragCursor(command.value);
      return;
    }
    if (command.action === "coupleRoomRaiseHand") {
      setRaisedHand(command.value);
      return;
    }
    if (typeof command.mic === "boolean") {
      localAudioMuted = !command.mic;
      if (voiceCapture) voiceCapture.sync();
      scheduleRefresh();
    }
    if ((command.close || command.hangup) && !hangupSent) notifyHangup("parent-command");
    if (session && typeof session.remoteInterfaceAPI === "function") {
      session.remoteInterfaceAPI({
        data: command,
        origin: event.origin,
        source: event.source
      });
    }
  }

  window.addEventListener("message", function (event) {
    if (!isTrustedParent(event)) {
      event.stopImmediatePropagation();
      event.preventDefault();
      return;
    }

    if (isEnvelope(event.data)) {
      event.stopImmediatePropagation();
      event.preventDefault();
      if (event.data.type === "bridge.hello") {
        var versions = event.data.payload && event.data.payload.supportedVersions;
        if (!Array.isArray(versions) || versions.indexOf(PROTOCOL_VERSION) === -1) {
          post("bridge.unsupported", { supportedVersions: [PROTOCOL_VERSION] }, event.data.id);
          return;
        }
        post("bridge.ready", {
          selectedVersion: PROTOCOL_VERSION,
          adapterVersion: ADAPTER_VERSION,
          capabilities: {
            commands: true,
            connectionState: true,
            participantState: true,
            tileState: true,
            layoutState: true,
            fileState: true,
            raisedHandState: true,
            statsInspection: true,
            transcription: true,
            originValidation: opaqueParent ? "source-and-nonce" : "exact"
          }
        }, event.data.id);
        lastRaisedHand = null;
        scheduleRefresh();
        return;
      }
      if (event.data.type === "command.execute") {
        executeCommand(event.data.payload && event.data.payload.command, event);
      }
      if (event.data.type === "transcription.capture") {
        var revision = ++voiceCommandRevision;
        var request = event.data.payload;
        if (request !== null && (!request || typeof request.key !== "string" ||
            request.key.length > 160 || !Number.isFinite(request.deadline) ||
            request.deadline > Date.now() + 20000)) return;
        if (!request && !voiceModule) { post("transcription.closed", {}); return; }
        voiceModule = voiceModule || import("./couple-transcription.js")
          .then(function (module) {
            voiceCapture = module.createVoiceCapture(post, function () {
              return localAudioMuted || !window.session || session.muted;
            });
            return voiceCapture;
          });
        voiceModule.then(function (capture) {
          if (revision === voiceCommandRevision) return capture.run(request);
        }).catch(function () {
          voiceModule = null;
          post("transcription.error", { reason: "Microphone recording is unavailable on this device." });
        });
      }
      return;
    }

    if (!allowedCommand(event.data)) {
      event.stopImmediatePropagation();
      event.preventDefault();
    }
  }, true);

  function setWallpaper(value) {
    var wallpapers = ["default", "sea", "purple", "camping", "space", "romance"];
    var wallpaper = typeof value === "string" ? value : "default";
    if (wallpapers.indexOf(wallpaper) === -1) return false;
    if (wallpaper === "default") {
      document.documentElement.style.removeProperty("--couple-room-wallpaper-image");
    } else {
      document.documentElement.style.setProperty(
        "--couple-room-wallpaper-image",
        'url("./media/couple-room/wallpapers/' + wallpaper + '.webp")'
      );
    }
    document.documentElement.dataset.coupleRoomWallpaper = wallpaper;
    return wallpaper;
  }

  function audioTargetLabel(target) {
    var holder = target && target.closest && target.closest(".holder");
    var labelNode = holder && holder.querySelector(".video-label");
    var uuid = target && target.dataset && (target.dataset.UUID || target.dataset.uuid);
    var peer = uuid && window.session && session.rpcs && session.rpcs[uuid];
    return String(
      (labelNode && labelNode.textContent)
      || (peer && peer.label)
      || (target && (target.id === "videosource" || target.id === "previewWebcam") ? "Your camera" : "Partner")
    ).trim().slice(0, 120) || "Partner";
  }

  function audioOutputOptions(deviceInfos, routingSupported) {
    var options = [];
    var seen = {};
    (deviceInfos || []).forEach(function (device) {
      if (!device || device.kind !== "audiooutput") return;
      var deviceId = String(device.deviceId || "default").slice(0, 512);
      if (!deviceId || seen[deviceId]) return;
      seen[deviceId] = true;
      var fallback = deviceId === "default" ? "System default" : "Speaker " + (options.length + 1);
      options.push({
        deviceId: deviceId,
        label: String(device.label || fallback).trim().slice(0, 120) || fallback
      });
    });
    if (!seen.default) {
      options.unshift({ deviceId: "default", label: "System default" });
    }
    return routingSupported ? options.slice(0, 32) : options.slice(0, 1);
  }

  function openAudioDestination(target) {
    var requestId = id();
    var routingSupported = Boolean(target && typeof target.setSinkId === "function");
    return enumerateDevices()
      .catch(function () { return []; })
      .then(function (deviceInfos) {
        var devices = audioOutputOptions(deviceInfos, routingSupported);
        var selectedDeviceId = String(
          target.manualSink || target.sinkId || session.sink || "default"
        );
        if (!devices.some(function (device) { return device.deviceId === selectedDeviceId; })) {
          selectedDeviceId = "default";
        }
        audioDestinationRequest = {
          requestId: requestId,
          target: target,
          allowedDeviceIds: devices.map(function (device) { return device.deviceId; })
        };
        post("audio.destination.request", {
          requestId: requestId,
          targetLabel: audioTargetLabel(target),
          devices: devices,
          selectedDeviceId: selectedDeviceId,
          routingSupported: routingSupported
        });
      });
  }

  async function setAudioDestination(value) {
    var request = audioDestinationRequest;
    if (
      !request
      || request.requestId !== value.requestId
      || request.allowedDeviceIds.indexOf(value.deviceId) === -1
    ) {
      post("audio.destination.result", {
        requestId: value.requestId,
        deviceId: value.deviceId,
        ok: false,
        error: "That speaker choice is no longer available."
      });
      return false;
    }

    var target = request.target;
    try {
      if (typeof target.setSinkId === "function") {
        await target.setSinkId(value.deviceId);
        target.manualSink = value.deviceId;
      } else if (value.deviceId === "default") {
        target.manualSink = false;
      } else {
        throw new Error("This WebKit version cannot route individual media.");
      }
      if (target.dataset && target.dataset.UUID) {
        session.audioEffects = true;
        updateIncomingAudioElement(target.dataset.UUID);
      }
      resetupAudioOut(target);
      audioDestinationRequest = null;
      post("audio.destination.result", {
        requestId: value.requestId,
        deviceId: value.deviceId,
        ok: true
      });
      return true;
    } catch (error) {
      post("audio.destination.result", {
        requestId: value.requestId,
        deviceId: value.deviceId,
        ok: false,
        error: String(error && error.message || "The speaker could not be selected.").slice(0, 240)
      });
      return false;
    }
  }

  function setRaisedHand(raised) {
    var button = document.getElementById("raisehandbutton");
    if (!button || typeof window.raisehand !== "function") return false;
    var current = button.dataset.raised === "1";
    if (current !== raised) window.raisehand();
    var next = button.dataset.raised === "1";
    if (next !== current) {
      post("hand.activity", {
        raised: next,
        sender: localDisplayName,
        local: true,
        sentAt: Date.now()
      });
    }
    scheduleRefresh();
    return next;
  }

  function audioMeterVideo(loudness, UUID) {
    if (UUID && session && session.rpcs && session.rpcs[UUID]) {
      return session.rpcs[UUID].videoElement || null;
    }
    var streamIds = loudness && typeof loudness === "object" ? Object.keys(loudness) : [];
    var streamId = streamIds[0];
    if (!streamId || !session) return null;
    if (streamId === session.streamID) {
      return document.getElementById("videosource") || document.getElementById("previewWebcam");
    }
    if (!session.rpcs) return null;
    var peerIds = Object.keys(session.rpcs);
    for (var i = 0; i < peerIds.length; i += 1) {
      var peer = session.rpcs[peerIds[i]];
      if (peer && peer.streamID === streamId) return peer.videoElement || null;
    }
    return null;
  }

  function updateAudioMeter(loudness, value, UUID) {
    var video = audioMeterVideo(loudness, UUID);
    var holder = video && video.closest && video.closest(".holder");
    if (!holder) return;
    var meter = holder.querySelector(".couple-room-audio-meter");
    if (!meter) {
      meter = document.createElement("div");
      meter.className = "couple-room-audio-meter";
      meter.setAttribute("aria-hidden", "true");
      meter.appendChild(document.createElement("span"));
      holder.appendChild(meter);
    }
    var normalized = Math.max(0, Math.min(1, (Number(value) - 2) / 48));
    meter.style.setProperty("--couple-room-audio-level", normalized.toFixed(3));
    meter.dataset.active = normalized > 0.035 ? "1" : "0";
    clearTimeout(meter.coupleRoomDecayTimer);
    meter.coupleRoomDecayTimer = setTimeout(function () {
      meter.style.setProperty("--couple-room-audio-level", "0");
      meter.dataset.active = "0";
    }, 260);
  }

  if (typeof originalPostLoudnessToIframe === "function") {
    window.postLoudnessToIframe = function (loudness, value, UUID) {
      updateAudioMeter(loudness, value, UUID);
      return true;
    };
  }

  var currentLayout = { mode: "auto", placements: [] };

  function stableTileId(container, video, order) {
    if (tileIds.has(container)) return tileIds.get(container);
    var streamId = video && video.dataset && (video.dataset.sid || video.dataset.streamid);
    var uuid = video && video.dataset && (video.dataset.UUID || video.dataset.uuid);
    var kind = container.classList.contains("is-screenshare") ? "screen" : "camera";
    var identity = String(streamId || uuid || container.id || order).slice(0, 120);
    var tileId = kind + ":" + identity + ":" + (++tileIdSequence);
    tileIds.set(container, tileId);
    return tileId;
  }

  function tileContainers() {
    return Array.prototype.slice.call(document.querySelectorAll(".container_holder_video")).filter(function (container) {
      var video = container.querySelector("video");
      if (!video) return tileMetadata.has(container);
      if (container.id === "minipreview") return false;
      if (video.id === "previewWebcam" || video.closest("#previewWebcamContainer")) return false;
      return true;
    });
  }

  function cleanTileChrome() {
    tileContainers().forEach(function (container) {
      var video = container.querySelector("video");
      if (video) video.removeAttribute("title");
    });
  }

  function clearContainerLayout(container) {
    var motion = tileMotions.get(container);
    if (motion) cancelAnimationFrame(motion.frame);
    tileMotions.delete(container);
    [
      "--couple-room-x",
      "--couple-room-y",
      "--couple-room-width",
      "--couple-room-height",
      "--couple-room-z"
    ].forEach(function (property) {
      container.style.removeProperty(property);
    });
    delete container.dataset.coupleRoomPlaced;
    var video = container.querySelector("video");
    if (video) {
      [
        "--couple-room-fit",
        "--couple-room-media-left",
        "--couple-room-media-top",
        "--couple-room-media-width",
        "--couple-room-media-height"
      ].forEach(function (property) {
        video.style.removeProperty(property);
      });
    }
  }

  function setVariable(element, property, value) {
    if (element.style.getPropertyValue(property) === value) return;
    element.style.setProperty(property, value);
  }

  // Animate visible footprints only. New targets start from the displayed
  // rectangle; gesture commands cancel motion and follow the pointer directly.
  function placeVisibleBounds(container, values) {
    var properties = ["--couple-room-x", "--couple-room-y", "--couple-room-width", "--couple-room-height"];
    var signature = values.join(",");
    var sizeSignature = values[2] + "," + values[3];
    var previous = tileMotions.get(container);
    var immediate = currentLayout.immediate || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (previous && previous.signature === signature) {
      if (!immediate) return false;
      if (!previous.frame && container.dataset.coupleRoomPlaced === "1") return false;
    }
    if (previous && previous.frame) cancelAnimationFrame(previous.frame);
    var sizeChanged = !previous || previous.sizeSignature !== sizeSignature;
    var motion = { signature: signature, sizeSignature: sizeSignature, frame: 0 };
    tileMotions.set(container, motion);
    function paint(progress, start) {
      properties.forEach(function (property, index) {
        var value = progress === 1 ? values[index] : start[index] + (values[index] - start[index]) * progress;
        setVariable(container, property, (value * 100) + "%");
      });
    }
    if (immediate || container.dataset.coupleRoomPlaced !== "1") {
      paint(1);
      return sizeChanged;
    }
    var rect = container.getBoundingClientRect();
    var start = [rect.left / window.innerWidth, rect.top / window.innerHeight, rect.width / window.innerWidth, rect.height / window.innerHeight];
    if (!(rect.width > 0 && rect.height > 0)) {
      paint(1);
      return sizeChanged;
    }
    var started = performance.now();
    function tick(now) {
      if (!container.isConnected) return;
      var progress = Math.min(1, (now - started) / 180);
      paint(1 - Math.pow(1 - progress, 3), start);
      if (progress < 1) {
        motion.frame = requestAnimationFrame(tick);
      } else {
        motion.frame = 0;
      }
    }
    motion.frame = requestAnimationFrame(tick);
    return sizeChanged;
  }

  function applyCurrentLayout() {
    var containers = tileContainers();
    var byId = {};
    var sizeChanged = false;
    containers.forEach(function (container, order) {
      var video = container.querySelector("video");
      var tileId = stableTileId(container, video, order);
      container.dataset.coupleRoomTileId = tileId;
      byId[tileId] = { container: container, video: video };
    });

    if (currentLayout.mode !== "custom") {
      containers.forEach(clearContainerLayout);
      document.documentElement.dataset.coupleRoomLayout = "auto";
      return { sizeChanged: true };
    }

    document.documentElement.dataset.coupleRoomLayout = "custom";
    var placedIds = {};
    currentLayout.placements.forEach(function (placement) {
      var target = byId[placement.tileId];
      if (!target) return;
      placedIds[placement.tileId] = true;
      var bounds = placement.bounds;
      var crop = placement.crop || { top: 0, right: 0, bottom: 0, left: 0 };
      var visibleWidth = 1 - crop.left - crop.right;
      var visibleHeight = 1 - crop.top - crop.bottom;
      if (
        placeVisibleBounds(target.container, [
          bounds.x + bounds.width * crop.left,
          bounds.y + bounds.height * crop.top,
          bounds.width * visibleWidth,
          bounds.height * visibleHeight
        ])
      ) {
        sizeChanged = true;
      }
      target.container.dataset.coupleRoomPlaced = "1";
      setVariable(target.container, "--couple-room-z", String(placement.zIndex || 1));
      if (target.video) {
        var nextFit = placement.fit;
        var nextLeft = (-crop.left / visibleWidth * 100) + "%";
        var nextTop = (-crop.top / visibleHeight * 100) + "%";
        var nextWidth = (100 / visibleWidth) + "%";
        var nextHeight = (100 / visibleHeight) + "%";
        if (
          target.video.style.getPropertyValue("--couple-room-fit") !== nextFit ||
          target.video.style.getPropertyValue("--couple-room-media-width") !== nextWidth ||
          target.video.style.getPropertyValue("--couple-room-media-height") !== nextHeight
        ) {
          sizeChanged = true;
        }
        setVariable(target.video, "--couple-room-fit", nextFit);
        setVariable(target.video, "--couple-room-media-left", nextLeft);
        setVariable(target.video, "--couple-room-media-top", nextTop);
        setVariable(target.video, "--couple-room-media-width", nextWidth);
        setVariable(target.video, "--couple-room-media-height", nextHeight);
      }
    });
    Object.keys(byId).forEach(function (tileId) {
      if (!placedIds[tileId]) {
        clearContainerLayout(byId[tileId].container);
        sizeChanged = true;
      }
    });
    return { sizeChanged: sizeChanged };
  }

  function setLayout(value) {
    if (!validLayoutValue(value)) return false;
    currentLayout = {
      mode: value.mode,
      immediate: value.immediate === true,
      placements: value.placements.map(function (placement) {
        return {
          tileId: placement.tileId,
          order: placement.order,
          bounds: {
            x: placement.bounds.x,
            y: placement.bounds.y,
            width: placement.bounds.width,
            height: placement.bounds.height
          },
          crop: placement.crop ? {
            top: placement.crop.top,
            right: placement.crop.right,
            bottom: placement.crop.bottom,
            left: placement.crop.left
          } : undefined,
          fit: placement.fit,
          zIndex: placement.zIndex
        };
      })
    };
    var changes = applyCurrentLayout();
    if (domObserver) domObserver.takeRecords();
    if (currentLayout.immediate) {
      if (changes.sizeChanged) {
        positionLabels();
        if (domObserver) domObserver.takeRecords();
      }
      return true;
    }
    scheduleRefresh();
    return true;
  }

  if (window.Commands) {
    window.Commands.coupleRoomWallpaper = setWallpaper;
    window.Commands.coupleRoomLayout = setLayout;
    window.Commands.coupleRoomAudioDestination = setAudioDestination;
    window.Commands.coupleRoomRaiseHand = setRaisedHand;
    window.Commands.togglescreenshare = function () {
      screenshareTypeDecider(session.screenshareType || (session.roomid ? 3 : 1));
      return session.screenShareState;
    };
  }

  window.updateUserList = function () {
    removeHiddenUsers();
  };

  function normalizedHandLabel(label) {
    var parser = document.createElement("div");
    parser.innerHTML = String(label || "");
    return String(parser.textContent || "")
      .replace(/:$/, "")
      .trim()
      .toLowerCase();
  }

  function handActivitySender(label, UUID) {
    var raw = label;
    if (UUID && session && session.rpcs && session.rpcs[UUID]) {
      raw = session.rpcs[UUID].label || session.rpcs[UUID].streamID || raw;
    }
    var parser = document.createElement("div");
    parser.innerHTML = String(raw || "Partner");
    return String(parser.textContent || "Partner")
      .replace(/:$/, "")
      .trim()
      .slice(0, 120) || "Partner";
  }

  function decorateRaisedHandElement(element) {
    if (!element || element.dataset.coupleRoomHandIcon === "1") return;
    element.textContent = "";
    var icon = document.createElement("img");
    icon.src = "./media/couple-room/icon-raise-hand.svg";
    icon.alt = "";
    icon.setAttribute("aria-hidden", "true");
    element.appendChild(icon);
    element.dataset.coupleRoomHandIcon = "1";
  }

  function resolveRemoteHandUuid(UUID, label) {
    var peers = (window.session && session.rpcs) || {};
    if (UUID && peers[UUID]) return UUID;
    var publisher = UUID && session.pcs && session.pcs[UUID];
    var streamId = publisher && publisher.streamID;
    var matches = Object.keys(peers).filter(function (id) {
      var peer = peers[id];
      if (!peer || peer.screenShare) return false;
      if (streamId) return peer.streamID === streamId;
      return !UUID && normalizedHandLabel(peer.label) === normalizedHandLabel(label);
    });
    // Display names are not identities: only use a unique legacy label match.
    return matches.length === 1 ? matches[0] : UUID || null;
  }

  function remoteHandIsRaised(UUID, peer) {
    if (!peer || peer.screenShare) return false;
    if (Object.prototype.hasOwnProperty.call(remoteRaisedHandsByUuid, UUID)) {
      return remoteRaisedHandsByUuid[UUID];
    }
    if (peer.streamID && Object.prototype.hasOwnProperty.call(remoteRaisedHandsByStreamId, peer.streamID)) {
      return remoteRaisedHandsByStreamId[peer.streamID];
    }
    return Boolean(peer.remoteRaisedHandElement && !peer.remoteRaisedHandElement.classList.contains("hidden"));
  }

  function setRemoteRaisedHand(UUID, label, raised) {
    var resolvedUUID = resolveRemoteHandUuid(UUID, label);
    if (resolvedUUID) {
      remoteRaisedHandsByUuid[resolvedUUID] = raised;
      var peer = (session.rpcs && session.rpcs[resolvedUUID]) || (session.pcs && session.pcs[UUID]);
      if (peer && peer.streamID) remoteRaisedHandsByStreamId[peer.streamID] = raised;
      if (peer) {
        decorateRaisedHandElement(peer.remoteRaisedHandElement);
        if (peer.remoteRaisedHandElement) peer.remoteRaisedHandElement.classList.toggle("hidden", !raised);
      }
      var control = document.getElementById("hands_" + resolvedUUID);
      if (control) control.classList.toggle("hidden", !raised);
    }
    scheduleRefresh();
  }

  function decorateRaisedHandElements() {
    var elements = document.querySelectorAll(".video-mute-state.raisedHand");
    for (var i = 0; i < elements.length; i += 1) {
      decorateRaisedHandElement(elements[i]);
    }
  }

  window.getChatMessage = function (msg, label, director, overlay, UUID) {
    var handMessage = typeof msg === "string" ? msg.trim().toLowerCase() : "";
    if (handMessage === "raised hand" || handMessage === "lowered hand") {
      var raised = handMessage === "raised hand";
      setRemoteRaisedHand(UUID, label, raised);
      post("hand.activity", {
        raised: raised,
        sender: handActivitySender(label, UUID),
        local: false,
        sentAt: Date.now()
      });
      return;
    }
    if (typeof msg === "string" && msg.indexOf(PREFIX) === 0) {
      if (msg.length > 4096) return;
      var data = {
        time: Date.now(),
        msg: msg,
        label: label ? String(label).slice(0, 120) : "",
        type: "recv"
      };
      window.parent.postMessage({ gotChat: data, chat: data, coupleRoomEvent: true }, targetOrigin);
      return;
    }
    return originalGetChatMessage.apply(this, arguments);
  };

  function removeHiddenUsers() {
    var nodes = document.querySelectorAll("#connectUsers,#closedList_connectUsers");
    for (var i = 0; i < nodes.length; i += 1) nodes[i].remove();
  }

  function notifyHangup(reason) {
    if (hangupSent) return;
    hangupSent = true;
    post("connection.state", {
      revision: ++revision,
      phase: "left",
      peerCount: 0,
      reason: reason || "vdo-hangup",
      lastChange: Date.now()
    });
    window.parent.postMessage({
      action: "couple-room-hangup",
      type: "couple-room.hangup",
      reason: reason || "vdo-hangup"
    }, targetOrigin);
  }

  function setImportant(element, property, value) {
    if (
      element.style.getPropertyValue(property) === value
      && element.style.getPropertyPriority(property) === "important"
    ) {
      return;
    }
    element.style.setProperty(property, value, "important");
  }

  function positionLabels() {
    var labels = document.querySelectorAll(".holder .video-label.toprounded");
    for (var i = 0; i < labels.length; i += 1) {
      var label = labels[i];
      var holder = label.closest(".holder");
      var video = holder && holder.querySelector("video");
      var offsetParent = label.offsetParent;
      if (!video || !offsetParent) continue;
      var videoRect = video.getBoundingClientRect();
      var parentRect = offsetParent.getBoundingClientRect();
      var contentLeft = videoRect.left;
      var contentTop = videoRect.top;
      var contentWidth = videoRect.width;
      var contentHeight = videoRect.height;
      var mediaWidth = video.style.getPropertyValue("--couple-room-media-width");
      var mediaHeight = video.style.getPropertyValue("--couple-room-media-height");
      var cropped = (mediaWidth && mediaWidth !== "100%") || (mediaHeight && mediaHeight !== "100%");
      if (cropped) {
        var holderRect = holder.getBoundingClientRect();
        contentLeft = holderRect.left;
        contentTop = holderRect.top;
        contentWidth = holderRect.width;
        contentHeight = holderRect.height;
      }
      var fit = window.getComputedStyle(video).objectFit;
      if (!cropped && (fit === "contain" || fit === "scale-down") && video.videoWidth && video.videoHeight) {
        var sourceRatio = video.videoWidth / video.videoHeight;
        var boxRatio = videoRect.width / videoRect.height;
        if (boxRatio > sourceRatio) {
          contentWidth = videoRect.height * sourceRatio;
          contentLeft += (videoRect.width - contentWidth) / 2;
        } else {
          contentHeight = videoRect.width / sourceRatio;
          contentTop += (videoRect.height - contentHeight) / 2;
        }
      }
      setImportant(label, "top", "auto");
      setImportant(label, "bottom", Math.max(0, parentRect.bottom - contentTop - contentHeight + 5) + "px");
      setImportant(label, "left", Math.max(0, contentLeft - parentRect.left + 5) + "px");
      setImportant(label, "max-width", Math.max(0, contentWidth - 10) + "px");
    }
  }

  function remoteAudioIsMuted(video, muteState) {
    var uuid = video && video.dataset && (video.dataset.UUID || video.dataset.uuid);
    var peer = uuid && window.session && session.rpcs && session.rpcs[uuid];
    if (peer && typeof peer.remoteMuteState !== "undefined") {
      return Boolean(peer.remoteMuteState);
    }
    return Boolean(
      muteState
      && !muteState.classList.contains("hidden")
      && !muteState.classList.contains("hidden2")
      && !muteState.classList.contains("unmuted")
    );
  }

  function localCameraIsOff() {
    if (!window.session) return false;
    var stream = session.streamSrc;
    var tracks = stream && stream.getVideoTracks ? stream.getVideoTracks() : [];
    return Boolean(session.videoMuted || session.remoteVideoMuted
      || (stream && (!tracks.length || tracks.every(function (track) { return !track.enabled || track.readyState === "ended"; }))));
  }

  function remoteCameraIsOff(peer) {
    return Boolean(peer && (peer.videoMuted || peer.video === false));
  }

  function ensureLabelStatusIcons(holder) {
    var label = holder.querySelector(".video-label");
    if (!label || label.querySelector(".couple-room-status-icons")) return;
    var icons = document.createElement("span");
    icons.className = "couple-room-status-icons";
    icons.setAttribute("aria-hidden", "true");
    ["hand", "mic", "camera"].forEach(function (kind) {
      var icon = document.createElement("span");
      icon.className = "couple-room-status-icon couple-room-status-" + kind;
      icons.appendChild(icon);
    });
    label.insertBefore(icons, label.firstChild);
  }

  function syncRemoteMuteDecorations() {
    var containers = document.querySelectorAll(".container_holder_video.is-not-screenshare");
    for (var i = 0; i < containers.length; i += 1) {
      var container = containers[i];
      var holder = container.querySelector(".holder");
      var video = holder && holder.querySelector("video");
      if (!holder || !video) continue;

      var muteStates = holder.querySelectorAll(".video-mute-state");
      var muteState = null;
      for (var j = 0; j < muteStates.length; j += 1) {
        if (muteStates[j].querySelector(".la-microphone-slash")) {
          muteState = muteStates[j];
          muteState.classList.add("couple-room-native-mute-state");
          break;
        }
      }

      var muted = video.id === "videosource"
        ? localAudioMuted
        : remoteAudioIsMuted(video, muteState);
      var uuid = video.dataset && (video.dataset.UUID || video.dataset.uuid);
      var peer = uuid && window.session && session.rpcs && session.rpcs[uuid];
      var cameraOff = video.id === "videosource" ? localCameraIsOff() : remoteCameraIsOff(peer);
      if (cameraOff) container.dataset.coupleRoomCameraOff = "1";
      else delete container.dataset.coupleRoomCameraOff;
      ensureLabelStatusIcons(holder);
      if (muted) {
        container.dataset.coupleRoomAudioMuted = "1";
      } else {
        delete container.dataset.coupleRoomAudioMuted;
      }
    }
  }

  function syncRaisedHandDecorations() {
    var containers = document.querySelectorAll(".container_holder_video.is-not-screenshare");
    var localButton = document.getElementById("raisehandbutton");
    for (var i = 0; i < containers.length; i += 1) {
      var container = containers[i];
      var holder = container.querySelector(".holder");
      var video = holder && holder.querySelector("video");
      if (!holder || !video) continue;

      var raised = false;
      if (video.id === "videosource") {
        raised = Boolean(localButton && localButton.dataset.raised === "1");
      } else {
        var UUID = video.dataset && (video.dataset.UUID || video.dataset.uuid);
        var peer = UUID && session && session.rpcs && session.rpcs[UUID];
        raised = remoteHandIsRaised(UUID, peer);
      }

      if (raised) {
        container.dataset.coupleRoomHandRaised = "1";
      } else {
        delete container.dataset.coupleRoomHandRaised;
      }
    }
  }

  function removeLegacyLabelStatusIcons() {
    var icons = document.querySelectorAll(".couple-room-label-status-icons");
    for (var i = 0; i < icons.length; i += 1) icons[i].remove();
  }

  function normalizedBounds(element) {
    var rect = element.getBoundingClientRect();
    var width = Math.max(1, window.innerWidth);
    var height = Math.max(1, window.innerHeight);
    return {
      x: Math.max(0, Math.min(1, rect.left / width)),
      y: Math.max(0, Math.min(1, rect.top / height)),
      width: Math.max(0, Math.min(1, rect.width / width)),
      height: Math.max(0, Math.min(1, rect.height / height))
    };
  }

  function statsInspectionPayload(target) {
    if (!target || typeof target.closest !== "function") return null;
    var container = target.closest(".container_holder_video");
    var video = target.tagName === "VIDEO" ? target : (container && container.querySelector("video"));
    if (!container || !video) return null;

    var holder = container.querySelector(".holder") || container;
    var uuid = (video.dataset && (video.dataset.UUID || video.dataset.uuid)) || holder.dataset.uuid || "";
    var peer = uuid && window.session && session.rpcs && session.rpcs[uuid];
    var local = video.id === "videosource" || video.id === "previewWebcam";
    var streamId = local
      ? (window.session && session.streamID || "")
      : ((video.dataset && (video.dataset.sid || video.dataset.streamid)) || holder.dataset.streamid || (peer && peer.streamID) || "");
    var labelNode = holder.querySelector(".video-label");
    var label = String(
      (labelNode && labelNode.textContent)
      || (peer && peer.label)
      || (local ? "Your camera" : "Partner")
    ).trim().slice(0, 120);

    return {
      tileId: stableTileId(container, video, 0),
      participantId: uuid || streamId || undefined,
      streamId: streamId || undefined,
      label: label || (local ? "Your camera" : "Partner"),
      direction: local ? "outbound" : "inbound",
      mediaKind: container.classList.contains("is-screenshare") ? "screen" : "camera",
      bounds: normalizedBounds(container)
    };
  }

  document.addEventListener("vdoninja:show-stats", function (event) {
    var payload = statsInspectionPayload(event.target);
    if (!payload || (!payload.participantId && !payload.streamId)) return;
    event.preventDefault();
    post("stats.inspect", payload);
  });

  document.addEventListener("vdoninja:audio-destination", function (event) {
    var target = event.target;
    if (!target || (target.tagName !== "VIDEO" && target.tagName !== "AUDIO")) return;
    event.preventDefault();
    openAudioDestination(target);
  });

  var peersObservedInTiles = {};

  function collectParticipants(tiles) {
    var participants = [];
    var peers = (window.session && session.rpcs) || {};
    if (window.session && session.streamID) {
      var localStream = session.streamSrc;
      var videoTracks = localStream && localStream.getVideoTracks ? localStream.getVideoTracks() : [];
      var audioTracks = localStream && localStream.getAudioTracks ? localStream.getAudioTracks() : [];
      participants.push({
        id: session.streamID,
        streamId: session.streamID,
        label: localDisplayName,
        role: "local",
        audio: !audioTracks.length ? "absent" : session.muted || localAudioMuted ? "muted" : "live",
        video: !videoTracks.length ? "absent" : session.videoMuted || session.remoteVideoMuted
          || videoTracks.every(function (track) { return !track.enabled || track.readyState === "ended"; }) ? "muted" : "live",
        connection: "connected",
        handRaised: Boolean(document.getElementById("raisehandbutton") && document.getElementById("raisehandbutton").dataset.raised === "1")
      });
    }
    var liveTileIdentities = {};
    tiles.forEach(function (tile) {
      if (tile.participantId) liveTileIdentities[tile.participantId] = true;
      if (tile.streamId) liveTileIdentities[tile.streamId] = true;
    });
    Object.keys(peers).forEach(function (peerId) {
      var peer = peers[peerId] || {};
      var hasLiveTile = Boolean(
        liveTileIdentities[peerId]
        || (peer.streamID && liveTileIdentities[peer.streamID])
      );
      if (hasLiveTile) peersObservedInTiles[peerId] = true;
      // A camera-off or reconnecting peer still owns its place even if VDO
      // removes the video element. Do not mistake presentation visibility for
      // departure; a closed peer without a live tile can leave the roster.
      var retainsPlace = peer.reconnecting || peer.video === false || peer.videoMuted;
      if (peersObservedInTiles[peerId] && !hasLiveTile && !retainsPlace) return;
      if (peer.closed && !peer.reconnecting && !hasLiveTile) return;
      participants.push({
        id: peerId,
        streamId: peer.streamID || undefined,
        label: String(peer.label || peer.streamID || "Partner").slice(0, 120),
        role: peer.screenShare ? "screen" : "guest",
        audio: peer.audio === false ? "absent" : peer.remoteMuteState ? "muted" : "live",
        video: peer.video === false ? "absent" : peer.videoMuted ? "muted" : "live",
        handRaised: remoteHandIsRaised(peerId, peer),
        connection: peer.closed ? "closed" : peer.reconnecting ? "reconnecting" : peer.connected === false ? "connecting" : "connected"
      });
    });
    return participants;
  }

  function activeVideoTrackId(video) {
    var stream = video && video.srcObject;
    var tracks = stream && typeof stream.getVideoTracks === "function" ? stream.getVideoTracks() : [];
    for (var i = 0; i < tracks.length; i += 1) {
      if (tracks[i] && tracks[i].readyState !== "ended") return tracks[i].id || "";
    }
    return "";
  }

  function collectTiles() {
    return tileContainers().map(function (container, order) {
      var holder = container.querySelector(".holder") || container;
      var video = container.querySelector("video");
      var label = holder.querySelector(".video-label");
      var idValue = stableTileId(container, video, order);
      var previous = tileMetadata.get(container) || {};
      var local = video && video.id === "videosource";
      var participantId = (local && window.session && session.streamID)
        || (video && video.dataset && (video.dataset.UUID || video.dataset.uuid))
        || holder.dataset.uuid || previous.participantId;
      var streamId = (video && video.dataset && (video.dataset.sid || video.dataset.streamid))
        || holder.dataset.streamid || (local && window.session && session.streamID) || previous.streamId;
      var peer = participantId && window.session && session.rpcs && session.rpcs[participantId];
      if (!video && participantId && (!peer || (peer.closed && !peer.reconnecting))) return null;
      var trackId = activeVideoTrackId(video);
      var previousTrackId = tileTrackIds.get(container) || "";
      var trackChanged = Boolean(previousTrackId && trackId !== previousTrackId);
      // Keep the last ID across a detached stream while the next camera connects.
      if (trackId) tileTrackIds.set(container, trackId);

      var fit = video ? window.getComputedStyle(video).objectFit : "none";
      var tile = {
        id: idValue,
        participantId: participantId || undefined,
        streamId: streamId || undefined,
        mediaKind: container.classList.contains("is-screenshare") ? "screen" : "camera",
        // Custom placements are a complete presentation: omitted IDs are hidden
        // by CSS, but remain members so a page change cannot trigger a leave loop.
        visible: currentLayout.mode === "custom" || container.getClientRects().length > 0,
        muted: Boolean(video && video.muted),
        fit: ["cover", "contain", "fill", "scale-down", "none"].indexOf(fit) >= 0 ? fit : "none",
        aspectRatio: (trackId || !previousTrackId) && video && video.videoWidth > 0 && video.videoHeight > 0
          ? video.videoWidth / video.videoHeight
          : (trackChanged ? undefined : previous.aspectRatio),
        order: order,
        label: label ? label.textContent.slice(0, 120) : previous.label,
        bounds: normalizedBounds(container)
      };
      tileMetadata.set(container, tile);
      return tile;
    }).filter(Boolean);
  }

  function collectFiles() {
    var hosted = (window.session && Array.isArray(session.hostedFiles)) ? session.hostedFiles : [];
    var progressNodes = document.querySelectorAll(".file-item .progress-text");
    return hosted.map(function (file, index) {
      var progressText = progressNodes[index] && progressNodes[index].textContent || "0";
      var progress = Math.max(0, Math.min(1, (parseFloat(progressText) || 0) / 100));
      return {
        id: String(file.id || "file-" + index).slice(0, 180),
        name: String(file.name || "Shared file").slice(0, 255),
        mime: file.type ? String(file.type).slice(0, 120) : undefined,
        direction: "send",
        peerId: file.restricted || undefined,
        size: Number.isFinite(file.size) ? Math.max(0, file.size) : 0,
        progress: progress,
        speed: 0,
        state: file.state === 0 ? "cancelled" : progress >= 1 ? "complete" : progress > 0 ? "transferring" : "queued"
      };
    });
  }

  function emitSnapshots() {
    var tiles = collectTiles();
    var participants = collectParticipants(tiles);
    var files = collectFiles();
    var remoteCount = participants.filter(function (participant) { return participant.role !== "local"; }).length;
    var phase = session && session.roomid
      ? (remoteCount ? "connected" : "joining")
      : "idle";
    var connection = {
      revision: ++revision,
      phase: phase,
      peerCount: remoteCount,
      localStreamId: session && session.streamID || undefined,
      lastChange: Date.now()
    };
    var layout = {
      revision: revision,
      mode: document.documentElement.dataset.coupleRoomLayout === "custom" ? "custom" : "auto",
      placements: tiles.map(function (tile) {
        return { tileId: tile.id, order: tile.order, bounds: tile.bounds };
      })
    };
    var signature = JSON.stringify([connection.phase, participants, tiles, layout, files]);
    if (signature === lastStateSignature) return;
    lastStateSignature = signature;
    post("connection.state", connection);
    post("participants.state", { revision: revision, participants: participants });
    post("tiles.state", { revision: revision, tiles: tiles });
    post("layout.state", layout);
    post("files.state", { revision: revision, files: files });
  }

  function hasVisibleHangup() {
    var nodes = document.querySelectorAll("#hangupContainer");
    for (var i = 0; i < nodes.length; i += 1) {
      var style = window.getComputedStyle(nodes[i]);
      if (style.display !== "none" && style.visibility !== "hidden" && nodes[i].getClientRects().length) return true;
    }
    return false;
  }

  function emitRaisedHandState() {
    var button = document.getElementById("raisehandbutton");
    var raised = Boolean(button && button.dataset.raised === "1");
    if (raised === lastRaisedHand) return;
    lastRaisedHand = raised;
    post("hand.state", { raised: raised });
  }

  function disableAudioTracks(stream) {
    if (!stream || typeof stream.getAudioTracks !== "function") return;
    stream.getAudioTracks().forEach(function (track) {
      track.enabled = false;
    });
  }

  function enforceLocalAudioMute() {
    if (!localAudioMuted || typeof session === "undefined" || !session) return;

    if (session.pendingMicRefreshTimeout) {
      clearTimeout(session.pendingMicRefreshTimeout);
      session.pendingMicRefreshTimeout = null;
    }

    if (session.muted !== true && typeof toggleMute === "function") {
      session.muted = true;
      toggleMute(true);
      if (typeof broadcastMicrophoneMuteState === "function") {
        broadcastMicrophoneMuteState();
      }
    } else {
      session.muted = true;
    }

    // VDO can replace the local MediaStream after the shell has already
    // applied its saved mute preference. Keep every replacement track muted.
    disableAudioTracks(session.streamSrc);
    disableAudioTracks(session.videoElement && session.videoElement.srcObject);
  }

  function refresh() {
    framePending = false;
    enforceLocalAudioMute();
    removeHiddenUsers();
    cleanTileChrome();
    if (currentLayout.immediate) {
      if (hasVisibleHangup()) notifyHangup("vdo-hangup-screen");
      return;
    }
    applyCurrentLayout();
    removeLegacyLabelStatusIcons();
    positionLabels();
    syncRemoteMuteDecorations();
    syncRaisedHandDecorations();
    decorateRaisedHandElements();
    if (hasVisibleHangup()) notifyHangup("vdo-hangup-screen");
    emitRaisedHandState();
    emitSnapshots();
  }

  function scheduleRefresh() {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(refresh);
  }

  function isAudioMeterStyleMutation(record) {
    if (record.type !== "attributes" || record.attributeName !== "style") return false;
    var target = record.target;
    return Boolean(
      target
      && target.classList
      && target.classList.contains("couple-room-audio-meter")
    );
  }

  var domObserver = new MutationObserver(function (records) {
    if (records.length && records.every(isAudioMeterStyleMutation)) return;
    scheduleRefresh();
  });
  domObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "data-streamid", "data-uuid", "data-sid", "data-raised"]
  });
  function handleVideoDimensionsEvent(event) {
    if (event.target && event.target.tagName === "VIDEO") scheduleRefresh();
  }
  document.addEventListener("loadedmetadata", handleVideoDimensionsEvent, true);
  document.addEventListener("resize", handleVideoDimensionsEvent, true);
  window.addEventListener("resize", scheduleRefresh);
  document.addEventListener("contextmenu", function (event) {
    if (event.target && event.target.closest && event.target.closest(".container_holder_video")) {
      event.preventDefault();
    }
  }, true);
  window.addEventListener("beforeunload", function () { notifyHangup("page-unload"); });
  removeHiddenUsers();
  scheduleRefresh();

  if (typeof originalUpdateUserList === "function") {
    originalUpdateUserList = originalUpdateUserList.bind(window);
  }
})();
