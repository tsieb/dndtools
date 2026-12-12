import { useState } from 'react';
import { Button, Dialog, Toaster } from '../../ds';
import { T, srOnly } from '../../app/screen-kit';
import { useI18n } from '../../i18n';
import { canOpenMailDraft, openMailDraft } from '../../platform/capabilities';
import { copyToClipboard } from '../../platform/preferences';
import { resolveAiProviderConfig } from '../../ai/providerConfig';
import {
	buildAiOutputReportEmail,
	isUsableSupportAddress,
	recordAiOutputReport,
} from '../../ai/outputReports';
import { LEGAL_IDENTITY } from '../legal/legalContent';

/**
 * "Report" on one assistant response (Google Play's AI-generated content policy).
 *
 * The dialog shows the whole email draft first: who it goes to, the subject and the body with the
 * response quoted in it. Only then can the DM open it in their mail app (or copy it, where the
 * runtime can't open a mail draft). Either action also records the report on this device. Nothing
 * is sent from the app: the DM sends the email themselves, or doesn't.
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
	const [open, setOpen] = useState(false);
	const [reported, setReported] = useState(false);
	const hasAddress = isUsableSupportAddress(supportAddress);
	const config = resolveAiProviderConfig();
	const modelLine = config?.model
		? `\n${t('settings.assistant.reportEmailModel', { provider: config.provider, model: config.model })}`
		: '';
	const email = buildAiOutputReportEmail({
		to: supportAddress,
		subject: t('settings.assistant.reportEmailSubject'),
		intro: t('settings.assistant.reportEmailIntro'),
		reasonPrompt: `${t('settings.assistant.reportEmailReason')}${modelLine}`,
		text,
	});
	const canOpen = hasAddress && canOpenMailDraft();

	const record = () => {
		if (!reported) recordAiOutputReport(text);
		setReported(true);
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

	return (
		<>
			<Button
				variant="ghost"
				size="sm"
				icon="flag"
				onClick={() => setOpen(true)}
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
				description={t('settings.assistant.reportDescription')}
				size="md"
				data-testid="ai-report-dialog"
				footer={
					<>
						<Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
							{t('common.action.cancel')}
						</Button>
						{!hasAddress ? (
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
					{hasAddress ? (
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
								style={{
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
								}}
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
				</div>
			</Dialog>
		</>
	);
}
