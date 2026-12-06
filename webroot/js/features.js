// features.js - Feature Loading, Rendering, and Backend Logic

let currentFeatures = {}; // Loaded from kernel
let pendingChanges = {};  // User edits
let showExperimental = false; // Experimental features toggle
let allowReadonlyPatch = false; // Allow patching read-only (info) features
let currentSchema = null; // Current feature schema
let currentProcCmdline = null; // Current /proc/cmdline
let currentFamily = null; // Current device family key for translation
let currentReadMode = 'kernel'; // Current boot feature read mode
let currentLiveReadMode = 'proc_cmdline'; // Current live feature read mode
let currentPatchMode = 'kernel'; // Current patch mode (kernel/header)
let currentDeviceFamily = null; // State for schema selection (set during init)
let currentLiveFeatures = {}; // Live values from runtime sources like fkfeatctl
let featuresLoaded = false; // Whether the current family has already rendered content
let loadedDeviceFamily = null; // Device family for the currently rendered content
let loadedMaliVersions = null; // Loaded mali_kbase_<ver> modules from lsmod

// --- Backend Communication ---

async function runBackend(action, ...args) {
    const scriptPath = '/data/adb/modules/floppy_companion/features_backend.sh';
    let cmd = `sh "${scriptPath}" ${action}`;
    if (args.length > 0) {
        cmd += ' "' + args.join('" "') + '"';
    }
    return await exec(cmd);
}

// Live log polling for backend operations
let logPollInterval = null;
const LOG_FILE = '/data/adb/modules/floppy_companion/.patch_log';

async function startLogPolling() {
    let lastContent = '';
    // Clear log file first
    await exec(`echo "" > "${LOG_FILE}"`);

    const terminalOutput = document.getElementById('terminal-output');
    logPollInterval = setInterval(async () => {
        try {
            const content = await exec(`cat "${LOG_FILE}" 2>/dev/null || echo ""`);
            if (content && content !== lastContent) {
                // Only show new lines
                const newLines = content.substring(lastContent.length);
                if (newLines.trim() && terminalOutput) {
                    terminalOutput.textContent += newLines;
                    terminalOutput.scrollTop = terminalOutput.scrollHeight;
                }
                lastContent = content;
            }
        } catch (e) {
            // Ignore polling errors
        }
    }, 200); // Poll every 200ms
}

function stopLogPolling() {
    if (logPollInterval) {
        clearInterval(logPollInterval);
        logPollInterval = null;
    }
}

// --- Feature Logic ---

// Set device type for schema selection (called from main.js)
function setDeviceContext(familyKey) {
    if (currentDeviceFamily !== familyKey) {
        featuresLoaded = false;
        loadedDeviceFamily = null;
        currentSchema = null;
        currentProcCmdline = null;
    }
    currentDeviceFamily = familyKey || null;
}

// Helper to expose to UI
window.loadFeaturesIfNeeded = function () {
    if (!featuresLoaded || loadedDeviceFamily !== currentDeviceFamily) {
        loadFeatures();
    }
}

async function loadFeatures() {
    const featuresContainer = document.getElementById('features-container');
    const fabApply = document.getElementById('fab-apply');

    if (!featuresContainer) return;

    featuresContainer.innerHTML = '<div class="loading-spinner"></div>';
    if (fabApply) {
        fabApply.style.display = 'none';
        if (window.updateBottomPadding) window.updateBottomPadding(false);
    }
    pendingChanges = {};
    currentLiveFeatures = {};
    featuresLoaded = false;
    loadedMaliVersions = null;

    try {
        // Load Feature Definitions
        const response = await fetch('features.json');
        if (!response.ok) throw new Error("Failed to load features.json");
        const featureData = await response.json();

        // Get device family data
        const familyKey = currentDeviceFamily;
        if (!familyKey || !featureData.device_families[familyKey]) {
            const unsupportedText = window.t ? t('features.noSupportYet') : '';
            const fallbackText = unsupportedText && !String(unsupportedText).startsWith('features.')
                ? unsupportedText
                : 'No feature support is available for this device yet.';
            featuresContainer.innerHTML = `<p class="text-center p-4">${fallbackText}</p>`;
            featuresLoaded = true;
            loadedDeviceFamily = familyKey;
            return;
        }

        const deviceFamily = featureData.device_families[familyKey];
        if (!deviceFamily) {
            throw new Error(`Unknown device family: ${familyKey}`);
        }

        const schema = deviceFamily.features;
        currentPatchMode = deviceFamily.patch_mode || 'kernel';
        currentReadMode = deviceFamily.read_mode || currentPatchMode;
        currentLiveReadMode = deviceFamily.live_read_mode || 'proc_cmdline';

        // Set global family for translation lookups
        currentFamily = familyKey;

        // Retrieve cmdline
        const procCmdline = await exec('cat /proc/cmdline');

        // Unpack
        const rawFeatures = await runBackend('unpack');

        if (!rawFeatures || !rawFeatures.includes('Unpack successful')) {
            featuresContainer.innerHTML = `<div class="p-4 text-center">Failed to unpack.<br><small>${rawFeatures || 'No output'}</small></div>`;
            featuresLoaded = true;
            loadedDeviceFamily = familyKey;
            return;
        }

        // Read boot-side features
        const featureOutput = await runBackend('read_features', currentReadMode);

        const startMarker = '---FEATURES_START---';
        const endMarker = '---FEATURES_END---';

        if (!featureOutput.includes(startMarker)) {
            featuresContainer.innerHTML = `<div class="p-4 text-center">Failed to read features.<br><small>${featureOutput}</small></div>`;
            featuresLoaded = true;
            loadedDeviceFamily = familyKey;
            return;
        }

        const content = featureOutput.split(startMarker)[1].split(endMarker)[0].trim();

        currentFeatures = {};
        const tokens = content.split(/\s+/);
        tokens.forEach(token => {
            if (token.includes('=')) {
                const [k, v] = token.split('=');
                currentFeatures[k] = v;
            }
        });

        if (currentLiveReadMode === 'fkfeat') {
            const liveOutput = await runBackend('read_live_features', 'fkfeat');

            if (!liveOutput.includes(startMarker)) {
                featuresContainer.innerHTML = `<div class="p-4 text-center">Failed to read live features.<br><small>${liveOutput}</small></div>`;
                featuresLoaded = true;
                loadedDeviceFamily = familyKey;
                return;
            }

            const liveContent = liveOutput.split(startMarker)[1].split(endMarker)[0].trim();
            const liveTokens = liveContent.split(/\s+/);
            liveTokens.forEach(token => {
                if (token.includes('=')) {
                    const [k, v] = token.split('=');
                    currentLiveFeatures[k] = v;
                }
            });
        }

        // Expose Unlocked Mode (superfloppy) for Tweaks gating
        if (currentFeatures.superfloppy !== undefined) {
            window.currentSuperfloppyMode = String(currentFeatures.superfloppy);
            document.dispatchEvent(new CustomEvent('superfloppyModeChanged', {
                detail: { mode: window.currentSuperfloppyMode, source: 'load' }
            }));
        }

        if (schema.some(f => f.key === 'mali.version')) {
            const lsmodOut = await exec('lsmod 2>/dev/null || true');
            const matches = new Set();
            const re = /^mali_kbase_([a-z0-9_]+)\b/gm;
            let m;
            while ((m = re.exec(lsmodOut || '')) !== null) {
                matches.add(m[1]);
            }
            if (matches.size > 0) {
                loadedMaliVersions = matches;
            }
        }

        renderFeatures(schema, procCmdline);
        featuresLoaded = true;
        loadedDeviceFamily = familyKey;

        // Visibility check for Read-Only Patch Toggle
        const readonlyContainer = document.getElementById('readonly-patch-container');
        if (readonlyContainer) {
            const hasInfoFeatures = schema.some(f => f.type === 'info' || f.readOnly);
            readonlyContainer.style.display = hasInfoFeatures ? 'block' : 'none';
            const roToggle = document.getElementById('readonly-patch-toggle');
            if (roToggle) roToggle.disabled = !hasInfoFeatures;
        }

    } catch (e) {
        featuresContainer.innerHTML = `<div class="p-4 text-center">Error: ${e.message}</div>`;
        featuresLoaded = true;
        loadedDeviceFamily = currentDeviceFamily;
    }
}

function renderFeatures(schema, procCmdline) {
    const featuresContainer = document.getElementById('features-container');
    const fabApply = document.getElementById('fab-apply');

    // Store for re-render when experimental toggle changes
    currentSchema = schema;
    currentProcCmdline = procCmdline;

    featuresContainer.innerHTML = '';

    const getIconData = function (name, fallback) {
        const def = window.FC && window.FC.icons && window.FC.icons.get ? window.FC.icons.get(name) : null;
        const p = def && def.paths && def.paths[0] ? def.paths[0] : null;
        const d = typeof p === 'string' ? p : (p && p.d ? p.d : '');

        return {
            viewBox: (def && def.viewBox) || (fallback && fallback.viewBox) || '0 0 24 24',
            d: d || (fallback && fallback.d) || ''
        };
    };

    const rebootIcon = getIconData('restart_alt', {
        viewBox: '0 0 24 24',
        d: 'M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z'
    });
    const infoIcon = getIconData('info', {
        viewBox: '0 0 24 24',
        d: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z'
    });
    const warningIcon = getIconData('warning', {
        viewBox: '0 0 24 24',
        d: 'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z'
    });

    if (!schema || schema.length === 0) {
        featuresContainer.innerHTML = '<p class="text-center p-4">No features defined for this device.</p>';
        return;
    }

    const getFeatureGroupOrder = (item) => {
        if (item.type === 'info' || item.readOnly) return 2;
        if (item.experimental) return 1;
        return 0;
    };

    const orderedSchema = schema
        .map((item, index) => ({ item, index }))
        .sort((a, b) => {
            const groupDiff = getFeatureGroupOrder(a.item) - getFeatureGroupOrder(b.item);
            return groupDiff !== 0 ? groupDiff : a.index - b.index;
        })
        .map(({ item }) => item);

    orderedSchema.forEach(item => {
        const hasCurrentVal = Object.prototype.hasOwnProperty.call(currentFeatures, item.key);
        const hasLiveVal = Object.prototype.hasOwnProperty.call(currentLiveFeatures, item.key);

        // Hide features if not present in cmdline / supported by fkfeat (only for 1280 and 2100)
        if ((currentFamily === '1280' || currentFamily === '2100') && !hasCurrentVal && !hasLiveVal) {
            return;
        }

        const hasExplicitZeroOption = item.type === 'select'
            && Array.isArray(item.options)
            && item.options.some(opt => String(opt.val) === '0');

        // Default Value Logic for toggle ON
        let defaultVal = '1';
        if (item.type === 'select' && item.options && item.options.length > 0) {
            const preferredDefault = hasExplicitZeroOption
                ? item.options.find(opt => String(opt.val) !== '0')
                : item.options[0];
            defaultVal = preferredDefault ? preferredDefault.val : item.options[0].val;
        }

        // Skip entirely if experimental and toggle off, UNLESS enabled
        const currentVal = hasCurrentVal
            ? String(currentFeatures[item.key])
            : (hasLiveVal ? String(currentLiveFeatures[item.key]) : (item.noDisable ? defaultVal : '0'));
        const isEnabled = (currentVal !== '0') || item.noDisable;
        if (item.experimental && !showExperimental && !isEnabled) {
            return;
        }

        const el = document.createElement('div');
        el.className = 'feature-card';

        // Int Toggle Logic: ON if currentVal is not '0'
        const isOn = isEnabled;

        let liveVal = null;
        if (hasLiveVal) {
            liveVal = String(currentLiveFeatures[item.key]);
        } else if (procCmdline && item.key) {
            const match = procCmdline.match(new RegExp(`${item.key.replace(/\./g, '\\.')}=([^\\s]+)`));
            if (match) liveVal = match[1];
        }

        // --- Status Icons Logic ---
        let statusIconsHtml = '';

        // 1. Reboot Warning
        if (liveVal !== null && liveVal !== currentVal) {
            const bubbleId = `bubble-reboot-${item.key}`;
            statusIconsHtml += `
                <div class="status-icon-wrapper beer">
                    <button type="button" class="status-icon-button icon-button transparent circle" aria-label="${t('features.tooltipReboot')}" onclick="toggleBubble('${bubbleId}', event)">
                        <svg class="status-icon reboot" viewBox="${rebootIcon.viewBox}">
                            <path fill="currentColor" d="${rebootIcon.d}"/>
                        </svg>
                    </button>
                    <div id="${bubbleId}" class="status-bubble hidden">
                        ${t('features.tooltipReboot')}
                    </div>
                </div>
            `;
        }

        // 2. Read-Only Warning
        if (item.type === 'info' || item.readOnly) {
            const bubbleId = `bubble-readonly-${item.key}`;
            const bubbleText = allowReadonlyPatch
                ? t('features.tooltipReadOnlyAllowed')
                : t('features.tooltipReadOnlyBlocked');
            statusIconsHtml += `
                <div class="status-icon-wrapper beer">
                    <button type="button" class="status-icon-button icon-button transparent circle" aria-label="${bubbleText}" onclick="toggleBubble('${bubbleId}', event)">
                        <svg class="status-icon warning" viewBox="${infoIcon.viewBox}">
                            <path fill="currentColor" d="${infoIcon.d}"/>
                        </svg>
                    </button>
                    <div id="${bubbleId}" class="status-bubble hidden">
                        ${bubbleText}
                    </div>
                </div>
            `;
        }

        // 3. Experimental Warning
        if (item.experimental) {
            const bubbleId = `bubble-experimental-${item.key}`;
            const experimentalViewBox = warningIcon.viewBox === '0 -960 960 960'
                ? '-64 -1024 1088 1088'
                : warningIcon.viewBox;
            statusIconsHtml += `
                <div class="status-icon-wrapper beer">
                    <button type="button" class="status-icon-button icon-button transparent circle" aria-label="${t('features.tooltipExperimental')}" onclick="toggleBubble('${bubbleId}', event)">
                        <svg class="status-icon experimental" viewBox="${experimentalViewBox}" aria-hidden="true">
                            <path fill="currentColor" d="${warningIcon.d}"/>
                        </svg>
                    </button>
                    <div id="${bubbleId}" class="status-bubble hidden">
                        ${t('features.tooltipExperimental')}
                    </div>
                </div>
            `;
        }

        // --- Switch Construction ---
        let headerControl = '';
        // Allow switch for all types, but treat explicit readOnly flag same as type 'info'
        const isInfo = item.type === 'info' || item.readOnly;
        const isReadOnly = isInfo && !allowReadonlyPatch;

        if (!item.noDisable) {
            headerControl = `
                <span class="beer switch-scope${isReadOnly ? ' readonly' : ''}">
                    <label class="switch">
                        <input type="checkbox" id="switch-${item.key}" ${isOn ? 'checked' : ''} ${isReadOnly ? 'disabled' : ''}
                            onchange="updateFeature('${item.key}', this.checked ? '${defaultVal}' : '0', this)">
                        <span></span>
                    </label>
                </span>
            `;
        }

        let bodyControls = '';

        if (item.type === 'select') {
            // Add "Disabled" option with translated strings
            const disabledLabel = t('features.optionDisabled');
            const disabledDesc = t('features.disabledDesc');
            const optionsWithDisabled = (hasExplicitZeroOption || item.noDisable)
                ? [...item.options]
                : [
                    { val: '0', label: disabledLabel, desc: disabledDesc, experimental: false, isDisabledOption: true },
                    ...item.options
                ];

            // Filter options
            const visibleOptions = optionsWithDisabled.filter(opt => {
                if (item.key === 'mali.version' && loadedMaliVersions && !loadedMaliVersions.has(String(opt.val))) {
                    return false;
                }
                return showExperimental || !opt.experimental || (opt.val === currentVal);
            });

            const optionsHtml = visibleOptions.map(opt => {
                const isSelected = (currentVal === opt.val);
                const selectedClass = isSelected ? 'selected' : '';
                const expBadge = opt.experimental
                    ? `<span class="experimental-badge" title="${t('features.tooltipExperimental')}"><svg class="experimental-badge-icon" viewBox="${warningIcon.viewBox}" width="16" height="16"><path fill="currentColor" d="${warningIcon.d}"/></svg></span>`
                    : '';

                return `
                <div class="option-item ${selectedClass} ${isReadOnly ? 'readonly' : ''}"
                     data-val="${opt.val}"
                     ${isReadOnly ? 'aria-disabled="true"' : `onclick="updateFeature('${item.key}', '${opt.val}', this)"`}>
                    ${expBadge}
                    <div class="option-header">
                        <span class="option-title">${tf(item.key, 'label', opt.val, currentFamily) || opt.label}</span>
                    </div>
                    <div class="option-body">
                        <div class="option-desc">${tf(item.key, 'desc', opt.val, currentFamily) || opt.desc || ''}</div>
                        <span class="option-val">${opt.val}</span>
                    </div>
                </div>
                `;
            }).join('');

            bodyControls = `<div class="option-list" id="ctrl-${item.key}">${optionsHtml}</div>`;
        }

        // Current Value Display
        let displayValText = currentVal;
        if (item.type === 'select' && item.options && item.options.length > 0 && hasExplicitZeroOption) {
            const currentOption = item.options.find(opt => String(opt.val) === currentVal);
            if (currentOption) {
                const currentLabel = tf(item.key, 'label', currentVal, currentFamily) || currentOption.label || currentVal;
                displayValText += ` (${currentLabel})`;
            }
        } else if (currentVal === '0') {
            displayValText += ' (' + (t('features.optionDisabled')) + ')';
        }
        const currentValueHtml = `
            <div class="current-value-display">
                <span class="current-value-label">${t('features.currentLabel')}</span>
                <span class="current-value-text">${displayValText}</span>
            </div>
        `;

        // Render
        el.innerHTML = `
            <div class="feature-header">
                <div class="feature-info">
                    <h3 class="feature-title">${tf(item.key, 'title', null, currentFamily) || item.title}</h3>
                    <div class="feature-key">${item.key || ''}</div>
                    <div class="feature-desc">${tf(item.key, 'desc', null, currentFamily) || item.desc || ''}</div>
                </div>
                <div class="feature-action">
                    ${headerControl}
                </div>
            </div>
            ${bodyControls}

            <div class="feature-footer">
                 ${currentValueHtml}
                 <div class="status-icon-container">
                     ${statusIconsHtml}
                 </div>
            </div>
        `;

        featuresContainer.appendChild(el);
    });
}

// User Interaction
window.updateFeature = function (key, val, target) {
    if (Object.keys(pendingChanges).length === 0) {
        // First change
    }

    pendingChanges[key] = val; // Store change

    // Live-update Unlocked Mode for Tweaks availability (even before Apply)
    if (key === 'superfloppy') {
        window.currentSuperfloppyMode = String(val);
        document.dispatchEvent(new CustomEvent('superfloppyModeChanged', {
            detail: { mode: window.currentSuperfloppyMode, source: 'pending' }
        }));
    }

    const switchInput = document.getElementById(`switch-${key}`);
    const fabApply = document.getElementById('fab-apply');

    if (target.type === 'checkbox') {
        // Handle Switch Toggle
        const controls = document.getElementById(`ctrl-${key}`);
        if (controls) {
            if (val === '0') {
                // Turned OFF: Select Disabled option (val 0)
                Array.from(controls.children).forEach(c => {
                    if (c.dataset.val === '0') c.classList.add('selected');
                    else c.classList.remove('selected');
                });
            } else {
                // Turned ON: Select chip matching val
                Array.from(controls.children).forEach(c => {
                    if (c.dataset.val === val) c.classList.add('selected');
                    else c.classList.remove('selected');
                });
            }
        }
    } else {
        // Handle Chip Click
        const container = target.parentElement;
        Array.from(container.children).forEach(c => c.classList.remove('selected'));
        target.classList.add('selected');

        // Sync Switch
        if (switchInput) {
            switchInput.checked = (val !== '0');
        }
    }

    if (fabApply) fabApply.style.display = 'flex';
    if (window.updateBottomPadding) window.updateBottomPadding(true);
};

// Persistence Logic
async function applyChanges() {
    if (Object.keys(pendingChanges).length === 0) return;

    const proceed = await showConfirmModal({
        title: t('modal.applyChangesTitle'),
        body: t('modal.applyChangesBody'),
        iconClass: 'warning',
        confirmText: t('modal.apply'),
        cancelText: t('modal.cancel')
    });
    if (!proceed) return;

    openModal();
    logToModal("Starting patch process...");

    // Construct args: key=val
    const patches = Object.entries(pendingChanges).map(([k, v]) => `${k}=${v}`);

    try {
        logToModal(`Applying patches (${currentPatchMode} mode): ` + patches.join(", "));

        // Start live log polling
        await startLogPolling();

        const terminalOutput = document.getElementById('terminal-output');
        // Pass patch mode as first arg
        const res = await runBackend('patch', currentPatchMode, ...patches);

        // Stop polling
        stopLogPolling();

        // Show any remaining output
        if (res && terminalOutput && !terminalOutput.textContent.includes(res)) {
            logToModal(res);
        }

        if (res && res.includes("Success")) {
            logToModal("\nPersisting changes...");

            // Persist changes to /cache/fk_feat
            for (const [key, val] of Object.entries(pendingChanges)) {
                // Use currentSchema from renderFeatures scope
                const feature = currentSchema.find(f => f.key === key);

                if (feature && feature.save) {
                    try {
                        let pRes;
                        const persistType = feature.persist_type || feature.type;
                        const shouldPersistZero = feature.persist_zero === true || persistType === 'keyval';

                        if (val === '0' && !shouldPersistZero) {
                            // Disabled: Remove from cache entirely
                            pRes = await exec(`sh /data/adb/modules/floppy_companion/persistence.sh remove "${key}"`);
                        } else {
                            // Enabled: Save to cache
                            pRes = await exec(`sh /data/adb/modules/floppy_companion/persistence.sh save "${key}" "${val}" "${persistType}"`);
                        }
                        logToModal(pRes.trim());
                    } catch (pe) {
                        logToModal(`Failed to persist ${key}: ${pe.message}`);
                    }
                }
            }

            // Check for incompatible Undervolt settings
            if (pendingChanges['superfloppy']) {
                const val = pendingChanges['superfloppy'];
                // Modes 1, 2, 3, 5 are overclock/unlocked modes incompatible with custom UV
                if (['1', '2', '3', '5'].includes(val)) {
                    logToModal("\nClearing incompatible undervolt settings...");
                    if (window.clearUndervoltPersistence) {
                        await window.clearUndervoltPersistence();
                        logToModal("Undervolt settings cleared.");
                    }
                }
            }

            logToModal("\nAll done! Please reboot.");
            const modalClose = document.getElementById('modal-close');
            if (modalClose) modalClose.classList.remove('hidden');

            const fabApply = document.getElementById('fab-apply');
            if (fabApply) fabApply.style.display = 'none';
            if (window.updateBottomPadding) window.updateBottomPadding(false);

            loadFeatures(); // Reload to sync
        } else {
            logToModal("\nFailed!");
            const modalClose = document.getElementById('modal-close');
            if (modalClose) modalClose.classList.remove('hidden');
        }
    } catch (e) {
        logToModal("Error: " + e.message);
        const modalClose = document.getElementById('modal-close');
        if (modalClose) modalClose.classList.remove('hidden');
    }
}

// Global Toggles
window.setExperimental = function (val) {
    showExperimental = val;
    if (currentSchema && currentProcCmdline !== null) {
        renderFeatures(currentSchema, currentProcCmdline);
    }
}

window.setReadonlyPatch = function (val) {
    allowReadonlyPatch = val;
    if (currentSchema && currentProcCmdline !== null) {
        renderFeatures(currentSchema, currentProcCmdline);
    }
}

// --- Bubble Logic ---
function positionStatusBubble(bubble) {
    if (!bubble) return;

    const isRtl = document.documentElement.dir === 'rtl';
    const viewportPadding = 8;
    const anchor = bubble.closest('.tooltip-anchor, .status-icon-wrapper') || bubble.parentElement;
    const anchorRect = anchor ? anchor.getBoundingClientRect() : null;

    // Reset inline style overrides from any previous positioning run
    bubble.style.transform = '';
    bubble.style.insetInlineStart = '';
    bubble.style.insetInlineEnd = '';
    bubble.classList.remove('bottom');

    let rect = bubble.getBoundingClientRect();
    const wouldClipTop = rect.top < viewportPadding;
    const hasRoomBelow = anchorRect
        ? (window.innerHeight - anchorRect.bottom) >= (rect.height + viewportPadding)
        : false;

    if (wouldClipTop && hasRoomBelow) {
        bubble.classList.add('bottom');
        rect = bubble.getBoundingClientRect();
    }

    const wouldClipBottom = rect.bottom > (window.innerHeight - viewportPadding);
    const hasRoomAbove = anchorRect
        ? anchorRect.top >= (rect.height + viewportPadding)
        : true;

    if (wouldClipBottom && hasRoomAbove) {
        bubble.classList.remove('bottom');
    }

    // Re-check rect after vertical adjustments
    rect = bubble.getBoundingClientRect();

    if (bubble.classList.contains('center')) {
        bubble.style.transform = isRtl ? 'translateX(50%)' : 'translateX(-50%)';
        rect = bubble.getBoundingClientRect();
    }

    // Adjust if bubble still goes offscreen horizontally after centering
    const clipsRight = rect.right > (window.innerWidth - viewportPadding);
    const clipsLeft = rect.left < viewportPadding;

    if (clipsRight) {
        bubble.classList.remove('center');
        bubble.style.transform = '';
        bubble.style.insetInlineStart = 'auto';
        bubble.style.insetInlineEnd = '0';
        bubble.style.maxWidth = `min(220px, ${window.innerWidth - viewportPadding * 2}px)`;
        rect = bubble.getBoundingClientRect();
        if (rect.right > (window.innerWidth - viewportPadding)) {
            // Even right-anchored clips — clamp to viewport right edge
            bubble.style.insetInlineEnd = `${viewportPadding}px`;
        }
    } else if (clipsLeft) {
        bubble.classList.remove('center');
        bubble.style.transform = '';
        bubble.style.insetInlineStart = '0';
        bubble.style.insetInlineEnd = 'auto';
        bubble.style.maxWidth = `min(220px, ${window.innerWidth - viewportPadding * 2}px)`;
        rect = bubble.getBoundingClientRect();
        if (rect.left < viewportPadding) {
            bubble.style.insetInlineStart = `${viewportPadding}px`;
        }
    }
}

window.toggleBubble = function (id, event) {
    if (event) event.stopPropagation();
    const bubble = document.getElementById(id);
    if (bubble) {
        // Hide all other bubbles first
        document.querySelectorAll('.status-bubble').forEach(b => {
            if (b.id !== id) b.classList.add('hidden');
        });
        const shouldShow = bubble.classList.contains('hidden');
        bubble.classList.toggle('hidden', !shouldShow);
        if (shouldShow) {
            requestAnimationFrame(() => positionStatusBubble(bubble));
        }
    }
}

// Hide bubbles when clicking anywhere else
document.addEventListener('click', () => {
    document.querySelectorAll('.status-bubble').forEach(b => {
        b.classList.add('hidden');
    });
});

// --- Expose pending changes check ---
window.hasPendingChanges = function () {
    return Object.keys(pendingChanges).length > 0;
};

// Listen for language changes to re-render features
document.addEventListener('languageChanged', (e) => {
    if (currentSchema && currentProcCmdline !== null) {
        renderFeatures(currentSchema, currentProcCmdline);
    }
});
