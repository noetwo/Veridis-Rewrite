// Owns the local version display. This build is maintained independently, so it never checks online for updates.
import { getAppContext } from '../host/appContext.js';
import { logger } from '../log.js';

let loadInFlight = false;

function makeElement(tagName, className, text = '') {
    const element = document.createElement(tagName);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
}

function releaseNoteItems(note) {
    return String(note || '').split(/[；;]/).map((item) => item.trim()).filter(Boolean);
}

function projectToolsVersion(message, version = null) {
    const content = document.getElementById('blai-tools-version-content');
    if (!content) return;
    content.replaceChildren();
    if (!version) {
        content.append(makeElement('p', 'blai-tools-version-status', message));
        return;
    }

    const details = makeElement('div', 'blai-tools-version-details');
    const row = makeElement('div', 'blai-tools-version-status-row');
    const current = makeElement('div', 'blai-tools-version-current');
    current.append(makeElement('span', 'blai-tools-version-label', '当前版本'));
    current.append(makeElement('strong', 'blai-tools-version-value', `v${version.localVersion}`));
    row.append(current);
    row.append(makeElement('p', 'blai-tools-version-status is-latest', message));
    details.append(row);

    const items = releaseNoteItems(version.updateNote);
    if (items.length) {
        const body = makeElement('div', 'blai-tools-version-body');
        const list = makeElement('ul', 'blai-tools-version-note-list');
        items.forEach((item) => list.append(makeElement('li', '', item)));
        body.append(list);
        details.append(body);
    }
    content.append(details);
}

/** There is no upstream release to compare against, so the feedback form never shows an outdated-version warning. */
export function projectFeedbackUpdateWarning() {
    document.getElementById('blai-feedback-form')?.querySelector('.blai-feedback-update-warning')?.remove();
}

/** Reads only the installed manifest; no remote repository is contacted. */
export async function initializeUpdateStatus() {
    projectToolsVersion('正在读取版本信息…');
    const appContext = getAppContext();
    let localManifest;
    try {
        localManifest = await appContext.readExtensionManifest(appContext.veridisExternalId);
    } catch (error) {
        logger.error('[Veridis Update] Failed to read the local manifest.', error);
        projectToolsVersion('暂时无法读取版本信息。');
        return;
    }
    const localVersion = String(localManifest?.version || '').trim();
    if (!localVersion) {
        projectToolsVersion('暂时无法读取版本信息。');
        return;
    }
    projectToolsVersion('独立维护版本，不检查在线更新', {
        localVersion,
        updateNote: String(localManifest?.update_note || '').trim(),
    });
}

/** Shows the local version once the Tools page is bound; repeated binding replaces the previous loader. */
export function bindUpdateStatusEvents(loadVersion) {
    // Remove handlers left by an older build that offered online check/update buttons.
    $(document).off('click', '#blai-tools-version-section [data-update-action="check"]');
    $(document).off('click', '#blai-tools-version-section [data-update-action="update"]');
    if (typeof loadVersion !== 'function' || loadInFlight) return;
    loadInFlight = true;
    Promise.resolve()
        .then(() => loadVersion())
        .catch((error) => {
            logger.warn('[Veridis Update] Failed to show the local version.', error);
            projectToolsVersion('暂时无法读取版本信息。');
        })
        .finally(() => { loadInFlight = false; });
}
