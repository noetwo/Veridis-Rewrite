// Feedback upload is disabled in this independently maintained build; nothing is ever sent to a remote server.

export function validateFeedbackAttachments(attachments) {
    if (attachments.length > 5) throw new Error('Select at most 5 attachments.');
    for (const file of attachments) {
        if (file.size > 10 * 1024 * 1024) throw new Error(`Attachment exceeds 10 MiB: ${file.name}`);
        if (!/^(image\/[^\s;]+|text\/[^\s;]+|application\/(pdf|json))$/i.test(file.type)) {
            throw new Error(`Attachment must be an image, PDF, text, or JSON file: ${file.name}`);
        }
    }
}

export async function submitFeedbackPayloadJson() {
    throw new Error('独立维护版本已关闭反馈上传，不会发送到任何服务器。');
}
