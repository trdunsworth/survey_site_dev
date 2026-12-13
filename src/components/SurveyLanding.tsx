import React, { useState } from 'react';
import SurveyForm from './SurveyForm';

// Save/resume is temporarily disabled: this page always starts a fresh
// survey and offers no way to resume a saved one. The token plumbing in
// surveyService is left in place so the previous behaviour can be restored
// by reverting this component and the matching SurveyForm changes.
const SurveyLanding: React.FC = () => {
    const [mode, setMode] = useState<'landing' | 'survey'>('landing');

    if (mode === 'survey') {
        return <SurveyForm />;
    }

    const handleStartNew = (): void => {
        // Discard any in-progress submission id so a fresh survey always starts.
        localStorage.removeItem('survey_submission_id');
        setMode('survey');
    };

    return (
        <div className="survey-landing">
            <div className="survey-landing__card">
                <h2 className="survey-landing__title">NENA PSAP Operations Survey</h2>
                <p className="survey-landing__subtitle">
                    Thank you for participating. This survey takes approximately 20–30 minutes.
                    Please plan to complete it in one session — progress cannot be saved or resumed.
                </p>

                <button className="survey-landing__start-btn" onClick={handleStartNew}>
                    Start New Survey
                </button>
            </div>
        </div>
    );
};

export default SurveyLanding;
