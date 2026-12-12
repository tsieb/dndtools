import { useState } from 'react';
import { AI_OUTPUT_REPORT_NOTE_LIMIT, type AiOutputReportReason } from '@dndtools/core';
import { Button, Callout, Dialog, Field, Select, Textarea, Toaster } from '../../ds';
import { T, srOnly } from '../../app/screen-kit';
import { useI18n, type MessageKey } from '../../i18n';
import { canOpenMailDraft, openMailDraft } from '../../platform/capabilities';
import { copyToClipboard } from '../../platform/preferences';
import { resolveAiProviderConfig } from '../../ai/providerConfig';
import {
	buildAiOutputReportEmail,
	buildAiOutputReportRequest,
	isUsableSupportAddress,
	recordAiOutputReport,
} from '../../ai/outputReports';
import { submitAiOutputReport } from '../../cloud/appApi';
import { useAuthIfMounted } from '../../cloud/AuthContext';
import { isAccountApiConfigured } from '../../cloud/config';
import { useCloudActions } from '../../cloud/offline';
import { LEGAL_IDENTITY } from '../legal/legalContent';

/** The reasons offered, in the order shown (the core's closed list). */
const REASONS: readonly { value: AiOutputReportReason; label: MessageKey }[] = [
	{ value: 'offensive', label: 'settings.assistant.reportReasonOffensive' },
	{ value: 'sexual', label: 'settings.assistant.reportReasonSexual' },
	{ value: 'harmful', label: 'settings.assistant.reportReasonHarmful' },
	{ value: 'other', label: 'settings.assistant.reportReasonOther' },
];

/**
 * "Report" on one assistant response (Google Play's AI-generated content policy).
 *
 * Signed in to a Lamplight account and online, the dialog sends the report from inside the app:
 * the DM picks a reason, may add a note, sees the response and a plain list of what is sent, and
 * presses Send. The app-api stores it without the account's identity (`cloud/appApi`
 * `submitAiOutputReport`).
 *
 * Otherwise (a build without the account service, signed out, offline, or a send that failed) the
 * dialog shows the whole email draft first: who it goes to, the subject and the body with the
 * response quoted in it. Only then can the DM open it in their mail app (or copy it, where the
 * runtime can't open a mail draft). Every path also records the report on this device.
 */
export function ReportAiResponse({
	text,
	supportAddress = LEGAL_IDENTITY.contactEmail,
}: {
	text: string;
	/** The app's support address. A dev build's `[PLACEHOLDER]` leaves only the local record. */
	supportAddress?: string;
}) {
	const { t } = useI18n();
	const auth = useAuthIfMounted();
	const { offline, offlineProps } = useCloudActions();
	const [open, setOpen] = useState(false);
	const [reported, setReported] = useState(false);
	const [reason, setReason] = useState<AiOutputReportReason>('offensive');
	const [note, setNote] = useState('');
	const [sending, setSending] = useState(false);
	const [sendFailed, setSendFailed] = useState(false);
	const signedIn = isAccountApiConfigured && auth?.status === 'signed-in';
	const sendInApp = signedIn && !offline && !sendFailed;
	const hasAddress = isUsableSupportAddress(supportAddress);
	const config = resolveAiProviderConfig();
	const modelLine = config?.model
		? `\n${t('settings.assistant.reportEmailModel', { provider: config.provider, model: config.model })}`
		: '';
	// After a failed send the DM has already chosen a reason (and maybe written a note): keep both.
	const reasonLabel = REASONS.find((r) => r.value === reason)?.label;
	const chosenLine =
		sendFailed && reasonLabel
			? `\n${t('settings.assistant.reportEmailReasonChosen', { reason: t(reasonLabel) })}${note.trim() ? `\n${note.trim()}` : ''}`
			: '';
	const email = buildAiOutputReportEmail({
		to: supportAddress,
		subject: t('settings.assistant.reportEmailSubject'),
		intro: t('settings.assistant.reportEmailIntro'),
		reasonPrompt: `${t('settings.assistant.reportEmailReason')}${chosenLine}${modelLine}`,
		text,
	});
	const canOpen = hasAddress && canOpenMailDraft();

	const openDialog = () => {
		setSendFailed(false);
		setOpen(true);
	};

	const record = () => {
		if (!reported) recordAiOutputReport(text);
		setReported(true);
	};

	const send = async () => {
		if (sending || offline) return;
		// Recorded first, so a send that fails still leaves the DM's own record.
		record();
		setSending(true);
		try {
			await submitAiOutputReport(
				buildAiOutputReportRequest({
					reason,
					note,
					text,
					provider: config?.provider,
					model: config?.model,
				}),
			);
			setOpen(false);
			Toaster.success(t('settings.assistant.reportSent'));
		} catch {
			// The dialog stays open on the email path, with the reason and note carried into it.
			setSendFailed(true);
		} finally {
			setSending(false);
		}
	};

	const openDraft = () => {
		record();
		setOpen(false);
		if (!openMailDraft(email.href)) Toaster.info(t('settings.assistant.reportSaved'));
	};

	const copyDraft = async () => {
		record();
		const copied = await copyToClipboard(
			`${t('settings.assistant.reportTo')}: ${email.to}\n${t('settings.assistant.reportSubject')}: ${email.subject}\n\n${email.body}`,
		);
		setOpen(false);
		Toaster.info(
			copied
				? t('settings.assistant.reportCopied', { address: email.to })
				: t('settings.assistant.reportSaved'),
		);
	};

	const keepLocally = () => {
		record();
		setOpen(false);
		Toaster.info(t('settings.assistant.reportSaved'));
	};

	const field = { font: `var(--text-xs)/1.6 ${T.sans}`, color: T.sub } as const;
	const quoted = {
		margin: T.space.zero,
		maxHeight: 240,
		overflowY: 'auto',
		padding: `${T.space.two} ${T.space.three}`,
		borderRadius: T.radius.md,
		border: `1px solid ${T.bd}`,
		background: T.alt,
		font: `var(--text-xs)/1.6 ${T.sans}`,
		color: T.ink,
		whiteSpace: 'pre-wrap',
	} as const;

	return (
		<>
			<Button
				variant="ghost"
				size="sm"
				icon="flag"
				onClick={openDialog}
				style={{ alignSelf: 'flex-start' }}
			>
				{reported ? t('settings.assistant.reported') : t('settings.assistant.report')}
				{/* Every response has one: the spoken name says which thing is reported. */}
				<span style={srOnly}> {t('settings.assistant.reportWhat')}</span>
			</Button>
			<Dialog
				open={open}
				onClose={() => setOpen(false)}
				title={t('settings.assistant.reportTitle')}
				description={
					sendInApp
						? t('settings.assistant.reportSendDescription')
						: t('settings.assistant.reportDescription')
				}
				size="md"
				data-testid="ai-report-dialog"
				footer={
					<>
						<Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
							{t('common.action.cancel')}
						</Button>
						{sendInApp ? (
							<Button
								variant="primary"
								size="sm"
								aria-busy={sending || undefined}
								disabled={sending}
								{...offlineProps}
								onClick={() => void send()}
							>
								{sending
									? t('settings.assistant.reportSending')
									: t('settings.assistant.reportSend')}
							</Button>
						) : !hasAddress ? (
							<Button variant="primary" size="sm" onClick={keepLocally}>
								{t('settings.assistant.reportKeep')}
							</Button>
						) : canOpen ? (
							<>
								<Button variant="secondary" size="sm" onClick={() => void copyDraft()}>
									{t('settings.assistant.reportCopy')}
								</Button>
								<Button variant="primary" size="sm" onClick={openDraft}>
									{t('settings.assistant.reportOpenEmail')}
								</Button>
							</>
						) : (
							<Button variant="primary" size="sm" onClick={() => void copyDraft()}>
								{t('settings.assistant.reportCopy')}
							</Button>
						)}
					</>
				}
			>
				<div style={{ display: 'flex', flexDirection: 'column', gap: T.space.two }}>
					{sendFailed && (
						<Callout tone="error" role="alert" data-testid="ai-report-send-failed">
							{t('settings.assistant.reportSendFailed')}
						</Callout>
					)}
					{sendInApp ? (
						<>
							<Field label={t('settings.assistant.reportReason')}>
								<Select
									value={reason}
									options={REASONS.map((r) => ({ value: r.value, label: t(r.label) }))}
									onChange={(e) => setReason(e.target.value as AiOutputReportReason)}
								/>
							</Field>
							<Field label={t('settings.assistant.reportNote')}>
								<Textarea
									value={note}
									rows={3}
									maxLength={AI_OUTPUT_REPORT_NOTE_LIMIT}
									placeholder={t('settings.assistant.reportNotePlaceholder')}
									onChange={(e) => setNote(e.target.value)}
								/>
							</Field>
							<pre
								data-testid="ai-report-response"
								tabIndex={0}
								aria-label={t('settings.assistant.reportResponse')}
								style={quoted}
							>
								{text}
							</pre>
							<div style={field}>{t('settings.assistant.reportWhatIsSent')}</div>
						</>
					) : hasAddress ? (
						<>
							<div style={field}>
								{t('settings.assistant.reportTo')}: <strong>{email.to}</strong>
							</div>
							<div style={field}>
								{t('settings.assistant.reportSubject')}: {email.subject}
							</div>
							<pre
								data-testid="ai-report-draft"
								tabIndex={0}
								aria-label={t('settings.assistant.reportBody')}
								style={quoted}
							>
								{email.body}
							</pre>
							{!canOpen && (
								<div style={field}>
									{t('settings.assistant.reportCopyHint', { address: email.to })}
								</div>
							)}
						</>
					) : (
						<div style={field}>{t('settings.assistant.reportNoAddress')}</div>
					)}
					{!sendInApp && !sendFailed && isAccountApiConfigured && (
						<div style={field}>{t('settings.assistant.reportSignInHint')}</div>
					)}
				</div>
			</Dialog>
		</>
	);
}
