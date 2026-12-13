import React, { useState, useEffect, useMemo, useCallback } from 'react';
import Question from './Question';
import surveyData from '../data/survey_data.json';
import type { SurveyData, Answers, AnswerValue, Question as QuestionType } from '../types';
import { useSubject, useObservable } from '../hooks/useObservable';
import {
    createAutoSaveStream,
    createSubmission,
    completeSubmission,
    networkStatus$,
    OfflineSaveQueue,
    loadStaticStore,
    type AnswerChange,
} from '../services/surveyService';
import { useMotherDuck } from '../hooks/useMotherDuck';
import { createMotherDuckService, type SurveySubmission } from '../services/motherduckService';

/**
 * Map of version keys to their corresponding survey data.
 *
 * Add a new version by dropping a snapshot beside survey_data.json (named
 * survey_data_YYYYMMDD.json) and adding one line here. The key is what gets
 * persisted as `survey_version` on a submission.
 *
 * An unknown key falls back to 'default' (see activeSurveyData below), so
 * removing a version here is safe for any submission still carrying it.
 */
const SURVEY_VERSIONS: Record<string, SurveyData> = {
    'default':   surveyData as SurveyData,
};
// Mirrors the validator's `otherIsNumeric` flag — question 27 (shift length)
// is the only radio whose "Other" free text must parse as a positive number.
// Stale entries here are silent: the guard only fires for type === 'radio',
// so an ID pointing at a numeric question never runs and never errors.
// Question 27 is "What is the length of shifts in hours?" — the only radio
// whose "Other (Please Specify)" free text must parse as a positive number.
// Keep this in sync with QUESTION_SCHEMA in server/answerValidator.ts and with
// NUMERIC_OTHER_QUESTION_IDS in Question.tsx.
const POSITIVE_NUMERIC_OTHER_QUESTION_IDS = new Set(['27', 27]);

/**
 * Whether the answer copy (downloaded .txt and printed PDF) includes the
 * question text alongside each answer.
 *
 * PENDING DISCUSSION: the working group has not yet decided whether respondents
 * should receive a file that pairs questions with their answers, or answers
 * only. Flip this flag to change both outputs without touching the render code.
 * Tracked as recommendation #12 in src/SURVEY_REVIEW_RECOMMENDATIONS.md.
 */
const INCLUDE_QUESTIONS_IN_RECEIPT = true;

const SurveyForm: React.FC = () => {
    const [currentSectionIndex, setCurrentSectionIndex] = useState<number>(0);
    const [answers, setAnswers] = useState<Answers>({});
    const [submissionId, setSubmissionId] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState<boolean>(false);
const [showReceipt, setShowReceipt] = useState<boolean>(false);
    const [isLoading, setIsLoading] = useState<boolean>(true);
    /** Key into SURVEY_VERSIONS — drives which survey data file is displayed. */
    const [surveyVersion] = useState<string>('default');

    // RxJS Subject for answer changes
    const answerChange$ = useSubject<AnswerChange>();

    // Offline queue for when network is unavailable
    const offlineQueue = useMemo(() => new OfflineSaveQueue(), []);

    // Network status
    const isOnline = useObservable(networkStatus$, navigator.onLine);

    // MotherDuck integration
    const motherDuck = useMotherDuck();
    const mdService = createMotherDuckService(() => motherDuck);

    const activeSurveyData = useMemo(
        () => SURVEY_VERSIONS[surveyVersion] ?? SURVEY_VERSIONS['default'],
        [surveyVersion]
    );

    const sections = activeSurveyData.sections;
    const currentSection = sections[currentSectionIndex];

    const normalizeAnswer = (answer: AnswerValue | undefined): string[] => {
        if (answer === undefined || answer === null) return [];
        if (Array.isArray(answer)) {
            return answer.map((item) => {
                if (typeof item === 'object' && item !== null) {
                    if ('option' in item && typeof item.option === 'string') return item.option;
                    if ('agency' in item && typeof (item as any).agency === 'string') return (item as any).agency;
                }
                return String(item);
            });
        }
        if (typeof answer === 'object') {
            if ('option' in answer && typeof answer.option === 'string') return [answer.option];
            if ('agency' in (answer as any) && typeof (answer as any).agency === 'string') return [(answer as any).agency];
        }
        return [String(answer)];
    };

    const isQuestionVisible = useCallback((question: QuestionType): boolean => {
        if (!question.showIf) return true;
        const dependencyAnswers = normalizeAnswer(answers[question.showIf.questionId]);
        return dependencyAnswers.some((val) => question.showIf!.anyOf.includes(val));
    }, [answers]);

    // Start a fresh submission on mount. Save/resume is temporarily
    // disabled: no stored submission or resume token is honoured, so
    // leaving and returning always starts over. Answers are still written
    // through the auto-save stream below because final submission (and the
    // MotherDuck sync at completion) reads them back from that store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => {
        const id = `survey_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        setSubmissionId(id);
        localStorage.setItem('survey_submission_id', id);
        setIsLoading(false);

        // Create submission in database using RxJS
        createSubmission(id).subscribe({
            next: (result) => {
                if (result.success) {
                    console.log('Submission created successfully');
                } else {
                    console.error('Failed to create submission:', result.error);
                }
            },
        });
    }, []);

    // Set up auto-save stream with RxJS. Answers are still persisted
    // through this stream because final submission reads them back from
    // the store; there is no longer any user-facing save/resume.
    useEffect(() => {
        const autoSave$ = createAutoSaveStream(answerChange$);

        const subscription = autoSave$.subscribe();

        return () => subscription.unsubscribe();
    }, [answerChange$]);

    // Process offline queue when network comes back online
    useEffect(() => {
        if (isOnline && offlineQueue.getQueueSize() > 0) {
            const subscription = offlineQueue.processQueue().subscribe({
                next: (results) => {
                    const successCount = results.filter((r) => r.success).length;
                    console.log(`Processed ${successCount}/${results.length} queued answers`);
                },
            });

            return () => subscription.unsubscribe();
        }
    }, [isOnline, offlineQueue]);

    const handleAnswerChange = useCallback((questionId: string | number, value: AnswerValue): void => {
        // Update local state immediately (optimistic update)
        setAnswers(prev => ({
            ...prev,
            [questionId]: value
        }));

        // Emit to RxJS stream for debounced auto-save
        if (submissionId) {
            const change: AnswerChange = {
                submissionId,
                questionId,
                answer: value,
            };

            if (isOnline) {
                // Online: send to auto-save stream
                answerChange$.next(change);
            } else {
                // Offline: add to queue
                offlineQueue.add(change);
            }
        }
    }, [submissionId, answerChange$, isOnline, offlineQueue]);

    const validateRequiredFields = (): boolean => {
        for (const question of currentSection.questions) {
            if (!isQuestionVisible(question)) continue;
            if (question.required) {
                const answer = answers[question.id];
                
                // Check if answer exists and is not empty
                if (answer === undefined || answer === null || answer === '') {
                    alert(`Question ${question.id} is required. Please provide an answer.`);
                    return false;
                }
                
                // For arrays (checkbox, agencies-with-count), check if not empty
                if (Array.isArray(answer) && answer.length === 0) {
                    alert(`Question ${question.id} is required. Please select at least one option.`);
                    return false;
                }
                
                // For objects (radio with other), check if has value
                if (typeof answer === 'object' && answer !== null && 'option' in answer) {
                    if (!answer.option) {
                        alert(`Question ${question.id} is required. Please select an option.`);
                        return false;
                    }
                }
            }
        }
        return true;
    };

    const validateOtherFields = (): boolean => {
        for (const question of currentSection.questions) {
            if (!isQuestionVisible(question)) continue;
            const answer = answers[question.id];
            
            // Check radio buttons with "Other"
            if (question.type === 'radio' && typeof answer === 'object' && answer !== null && 'option' in answer) {
                const isOther = /\bother\b/i.test(answer.option);
                if (isOther && (!answer.otherText || answer.otherText.trim() === '')) {
                    alert(`Please specify details for the "Other" option in question ${question.id}.`);
                    return false;
                }

                if (isOther && POSITIVE_NUMERIC_OTHER_QUESTION_IDS.has(question.id)) {
                    const numericValue = Number(answer.otherText);
                    if (!Number.isFinite(numericValue) || numericValue <= 0) {
                        alert(`Please enter a positive numeric value for question ${question.id}.`);
                        return false;
                    }
                }
            }
            
            // Check checkboxes with "Other"
            if (question.type === 'checkbox' && Array.isArray(answer)) {
                for (const item of answer) {
                    if (typeof item === 'object' && item !== null && 'option' in item) {
                        const isOther = /\bother\b/i.test(item.option);
                        if (isOther && (!item.otherText || item.otherText.trim() === '')) {
                            alert(`Please specify details for the "Other" option in question ${question.id}.`);
                            return false;
                        }
                    }
                }
            }
            
            // Check agencies-with-count with "Other"
            if (question.type === 'agencies-with-count' && Array.isArray(answer)) {
                for (const item of answer) {
                    if (typeof item === 'object' && item !== null && 'agency' in item) {
                        const isOther = /\bother\b/i.test(item.agency);
                        if (isOther && (!item.otherType || item.otherType.trim() === '')) {
                            alert(`Please specify the agency type for the "Other" option in question ${question.id}.`);
                            return false;
                        }
                    }
                }
            }
        }
        return true;
    };

    const handleNext = (): void => {
        if (!validateRequiredFields() || !validateOtherFields()) {
            return;
        }
        if (currentSectionIndex < sections.length - 1) {
            setCurrentSectionIndex(currentSectionIndex + 1);
            window.scrollTo(0, 0);
        }
    };

    const handlePrev = (): void => {
        if (currentSectionIndex > 0) {
            setCurrentSectionIndex(currentSectionIndex - 1);
            window.scrollTo(0, 0);
        }
    };

    const handleSubmit = (): void => {
        if (!validateRequiredFields() || !validateOtherFields()) {
            return;
        }
        if (submissionId) {
            setIsSaving(true);
            
            // Use RxJS observable for submission
            completeSubmission(submissionId).subscribe({
                next: (result) => {
                    setIsSaving(false);
                    if (result.success) {
                        // Sync to MotherDuck (non-blocking, best effort)
                        if (motherDuck.isConnected) {
                            syncToMotherDuck(submissionId);
                        }
                        // Clear localStorage on successful submission
                        localStorage.removeItem('survey_submission_id');
                        localStorage.removeItem(`survey_section_${submissionId}`);
                        setShowReceipt(true);
                    } else {
                        alert('Survey data saved locally. Thank you!');
                    }
                },
                error: (err) => {
                    setIsSaving(false);
                    console.error('Failed to complete submission:', err);
                    alert('Survey data saved locally. Thank you!');
                },
            });

            // Note: In production, you might want to store this subscription
            // to unsubscribe if component unmounts during submission
        }
    };

    // Sync completed survey to MotherDuck
    const syncToMotherDuck = (completedSubmissionId: string): void => {
        if (!motherDuck.isConnected) return;

        // Retrieve the completed submission from localStorage
        const store = loadStaticStore();
        const submission = store.submissions[completedSubmissionId];
        if (!submission) {
            console.warn('MotherDuck sync: submission not found in localStorage');
            return;
        }

        // Prepare submission data for MotherDuck
        const mdSubmission: SurveySubmission = {
            submission_id: submission.submission_id,
            created_at: submission.created_at,
            completed_at: submission.completed_at ?? submission.updated_at,
            survey_version: submission.survey_version,
            current_section_index: submission.current_section_index,
            last_question_id: submission.last_question_id,
            updated_at: submission.updated_at,
            answers: submission.answers,
        };

        // Fire-and-forget with error logging
        mdService.submitSurvey(mdSubmission)
            .then(() => console.log('✅ Synced to MotherDuck:', completedSubmissionId))
            .catch(err => console.warn('⚠️ MotherDuck sync failed (data safe in localStorage):', err));
    };
    
    // Calculate progress
    const progress = Math.round(((currentSectionIndex + 1) / sections.length) * 100);

    // Show loading state
    if (isLoading) {
        return (
            <div className="survey-form" style={{ textAlign: 'center', padding: '40px' }}>
                <p>Loading survey...</p>
            </div>
        );
    }

    const formatAnswer = (value: unknown): string => {
        if (value === null || value === undefined) return '';
        if (Array.isArray(value)) {
            return value
                .map(item => {
                    if (item && typeof item === 'object' && 'agency' in (item as Record<string, unknown>)) {
                        const rec = item as { agency: string; count: number | string };
                        return `${rec.agency}: ${rec.count}`;
                    }
                    return String(item);
                })
                .join('; ');
        }
        if (typeof value === 'object') return JSON.stringify(value);
        return String(value);
    };

    const buildReceiptText = (): string => {
        const lines: string[] = [];
        lines.push('NENA 2026 PSAP Survey - copy of your answers');
        lines.push('Reference year (per survey): calendar year 2025 (January 1 - December 31, 2025).');
        lines.push(`Generated: ${new Date().toISOString()}`);
        lines.push('');
        lines.push('This copy is generated in your browser and was never sent to any server.');
        lines.push('');
        for (const section of sections) {
            const pairs = section.questions
                .filter(q => (answers[q.id] !== undefined && answers[q.id] !== null && answers[q.id] !== ''));
            if (pairs.length === 0) continue;
            lines.push(`==== ${section.title} ====`);
            for (const question of pairs) {
                lines.push('');
                if (INCLUDE_QUESTIONS_IN_RECEIPT) {
                    lines.push(question.text);
                }
                lines.push(`  -> ${formatAnswer(answers[question.id])}`);
            }
            lines.push('');
        }
        return lines.join('\\n');
    };

    const handleDownloadAnswers = (): void => {
        const blob = new Blob([buildReceiptText()], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'nena-2026-psap-survey-answers.txt';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    const handlePrintAnswers = (): void => {
        const printWindow = window.open('', '_blank');
        if (!printWindow) return;
        const escape = (s: string) => s
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        let html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">';
        html += '<title>NENA 2026 PSAP Survey - Copy of your answers</title>';
        html += '<style>';
        html += 'body{font-family:system-ui,Segoe UI,Arial,sans-serif;margin:1rem;color:#111;}';
        html += 'h1{font-size:1.25rem;margin:0 0 .4rem;}';
        html += 'h2{font-size:1.05rem;margin:1.2rem 0 .3rem;color:#004085;border-bottom:1px solid #ccc;padding-bottom:.2rem;}';
        html += 'p.q{font-weight:600;margin:.6rem 0 .1rem;}';
        html += 'p.a{margin:0 0 .4rem;}';
        html += 'p.meta{color:#555;font-size:.85rem;margin:.15rem 0;}';
        html += '@media print{button{display:none;}}';
        html += '</style></head><body>';
        html += '<h1>NENA 2026 PSAP Survey - Copy of your answers</h1>';
        html += `<p class="meta">Reference year (per survey): calendar year 2025 (Jan 1 - Dec 31, 2025). Generated ${escape(new Date().toLocaleString())}.</p>`;
        html += '<p class="meta">This copy is for your records. It is generated in your browser and was never sent to any server.</p>';
        for (const section of sections) {
            const pairs = section.questions.filter(q =>
                q && answers[q.id] !== undefined && answers[q.id] !== null && answers[q.id] !== '');
            if (pairs.length === 0) continue;
            html += `<h2>${escape(section.title)}</h2>`;
            for (const question of pairs) {
                if (INCLUDE_QUESTIONS_IN_RECEIPT) {
                    html += `<p class="q">${escape(question.text)}</p>`;
                }
                html += `<p class="a">&rarr; ${escape(formatAnswer(answers[question.id]))}</p>`;
            }
        }
        html += '<button onclick="window.print()">Print / Save as PDF</button></body></html>';
        printWindow.document.write(html);
        printWindow.document.close();
        printWindow.focus();
        setTimeout(() => printWindow.print(), 300);
    };

    return (
        <div className="survey-form">
            {showReceipt && (
                <div
                    role="dialog"
                    aria-modal="true"
                    style={{
                        position: 'fixed',
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        background: 'rgba(0,0,0,0.55)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        zIndex: 1000,
                    }}
                >
                    <div
                        style={{
                            background: '#fff',
                            color: '#111',
                            padding: '1.25rem',
                            borderRadius: '10px',
                            maxWidth: '480px',
                            width: '90%',
                            boxShadow: '0 10px 30px rgba(0,0,0,.25)',
                        }}
                    >
                        <h2 style={{ marginTop: 0 }}>Survey submitted</h2>
                        <p>Thank you for your participation. Your response has been recorded.</p>
                        <p>
                            You can download or print a copy of your own answers now. This is generated entirely
                            in your browser and was never sent to any server.
                        </p>
                        <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', marginTop: '1rem' }}>
                            <button type="button" className="primary" onClick={handleDownloadAnswers}>
                                Download (.txt)
                            </button>
                            <button type="button" className="secondary" onClick={handlePrintAnswers}>
                                Print / Save as PDF
                            </button>
                            <button type="button" className="secondary" onClick={() => setShowReceipt(false)}>
                                Close
                            </button>
                        </div>
                        <p style={{ fontSize: '.78rem', color: '#666', marginTop: '1rem' }}>
                            If you close this without downloading or printing, the copy is no longer
                            recoverable from this browser.
                        </p>
                    </div>
                </div>
            )}
            <div className="progress-bar-container">
                <div className="progress-bar" style={{ width: `${progress}%` }}></div>
            </div>

            <div className="section-header">
                <h2>{currentSection.title}</h2>
                <span className="step-indicator">
                    Section {currentSectionIndex + 1} of {sections.length}
                    {/* Section navigation with completion indicators */}
                    <div style={{ 
                        marginTop: '12px', 
                        display: 'flex', 
                        gap: '6px', 
                        justifyContent: 'center',
                        flexWrap: 'wrap'
                    }}>
                        {sections.map((section, idx) => {
                            const hasAnswers = section.questions.some(q => 
                                answers[q.id] !== undefined && answers[q.id] !== null && answers[q.id] !== ''
                            );
                            const isCurrent = idx === currentSectionIndex;
                            
                            return (
                                <div
                                    key={idx}
                                    style={{
                                        width: '24px',
                                        height: '24px',
                                        borderRadius: '50%',
                                        backgroundColor: isCurrent ? '#0066cc' : hasAnswers ? '#28a745' : '#e0e0e0',
                                        color: isCurrent || hasAnswers ? 'white' : '#666',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        fontSize: '11px',
                                        fontWeight: 'bold',
                                        cursor: 'pointer',
                                        border: isCurrent ? '2px solid #004085' : 'none',
                                        boxSizing: 'border-box'
                                    }}
                                    title={`${section.title}${hasAnswers ? ' (has answers)' : ''}`}
                                    onClick={() => setCurrentSectionIndex(idx)}
                                >
                                    {hasAnswers && !isCurrent ? '✓' : idx + 1}
                                </div>
                            );
                        })}
                    </div>
                </span>
            </div>

            <div className="questions-list">
                {currentSection.questions
                    .filter(isQuestionVisible)
                    .map(q => (
                        <Question
                            key={q.id}
                            question={q}
                            value={answers[q.id]}
                            onChange={handleAnswerChange}
                        />
                    ))}
            </div>

            {/* Answer-copy option on the Closing section.
                Format (questions alongside answers)
                is governed by INCLUDE_QUESTIONS_IN_RECEIPT above. */}
            {currentSectionIndex === sections.length - 1 && (
                <div
                    style={{
                        marginTop: '1.25rem',
                        padding: '1rem',
                        border: '1px solid #cfe2ff',
                        borderRadius: '6px',
                        background: '#f0f6ff',
                    }}
                >
                    <p style={{ margin: '0 0 .5rem', fontWeight: 600 }}>
                        Keep a copy of your answers
                    </p>
                    <p style={{ margin: '0 0 .75rem', fontSize: '.9rem', color: '#333' }}>
                        You can download or print a copy of your own answers now. This is
                        generated entirely in your browser and is never sent to any server.
                        {INCLUDE_QUESTIONS_IN_RECEIPT
                            ? ' The file includes each question alongside your answer.'
                            : ' The file includes your answers only.'}
                    </p>
                    <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
                        <button type="button" className="secondary" onClick={handleDownloadAnswers}>
                            Download (.txt)
                        </button>
                        <button type="button" className="secondary" onClick={handlePrintAnswers}>
                            Print / Save as PDF
                        </button>
                    </div>
                </div>
            )}

            <div className="pagination-controls">
                <button
                    onClick={handlePrev}
                    disabled={currentSectionIndex === 0}
                    className="secondary"
                >
                    Previous
                </button>

                {currentSectionIndex < sections.length - 1 ? (
                    <button onClick={handleNext} className="primary">
                        Next
                    </button>
                ) : (
                    <button 
                        className="primary" 
                        onClick={handleSubmit}
                        disabled={isSaving}
                    >
                        {isSaving ? 'Submitting...' : 'Submit'}
                    </button>
                )}
            </div>
        </div>
    );
};

export default SurveyForm;
