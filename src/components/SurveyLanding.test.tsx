import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import SurveyLanding from './SurveyLanding';

vi.mock('./SurveyForm', () => ({
  default: () => <div>Survey Form View</div>,
}));

describe('SurveyLanding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/');
  });

  it('shows the start button and no resume form (save/resume disabled)', () => {
    render(<SurveyLanding />);

    expect(screen.getByRole('button', { name: 'Start New Survey' })).toBeInTheDocument();
    expect(screen.queryByText('Resume a Saved Survey')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume Survey' })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Paste your save code here')).not.toBeInTheDocument();
  });

  it('starts a new survey from the start button', async () => {
    const user = userEvent.setup();

    render(<SurveyLanding />);

    await user.click(screen.getByRole('button', { name: 'Start New Survey' }));

    expect(screen.getByText('Survey Form View')).toBeInTheDocument();
  });

  it('does not auto-resume when the URL carries an old resume token', () => {
    window.history.replaceState({}, '', '/?t=abc123');

    render(<SurveyLanding />);

    expect(screen.getByRole('button', { name: 'Start New Survey' })).toBeInTheDocument();
    expect(screen.queryByText('Survey Form View')).not.toBeInTheDocument();
  });
});
