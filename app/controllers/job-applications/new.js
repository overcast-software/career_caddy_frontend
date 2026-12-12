import Controller from '@ember/controller';
import { service } from '@ember/service';
import { action } from '@ember/object';
import { tracked } from '@glimmer/tracking';
import { instantFromCalendarDate } from 'career-caddy-frontend/utils/tz';
export default class JobApplicationsNewController extends Controller {
  @service store;
  @service router;
  @service flashMessages;
  @tracked selectedJobPost;
  @tracked selectedResume;
  @tracked selectedStatus = 'Unvetted';
  @tracked selectedCoverLetter;

  get coverLetters() {
    const coverLetters = this.store.peekAll('cover-letter');
    if (this.selectedJobPost) {
      return coverLetters.filter(
        (cl) => cl.jobPost.id === this.selectedJobPost.id,
      );
    } else {
      return coverLetters;
    }
  }

  get resumes() {
    return this.store.peekAll('resume');
  }

  get jobPosts() {
    return this.store.peekAll('job-post');
  }

  get statuses() {
    return [
      'Unvetted',
      'Vetted Good',
      'Applied',
      'Contact',
      'Interview Scheduled',
      'Interviewed',
      'Technical Test',
      'Awaiting Decision',
      'Offer',
      'Accepted',
      'Declined',
      'Vetted Bad',
      'Rejected',
      'Expired',
      'Archived',
    ];
  }

  @action updateField(field, event) {
    const app = this.model;
    if (field === 'appliedAt') {
      // The input gives a calendar day; the api stores an instant.
      // instantFromCalendarDate lands it on that day in LOCAL_TZ, so
      // formatInstant renders the day back unchanged and the server's
      // TruncDate buckets it on the day the user meant. valueAsDate
      // gave midnight UTC, which is the afternoon before in PST — the
      // value read back a day early and each save moved it again.
      // CC-297.
      app.appliedAt = instantFromCalendarDate(event.target.value);
    } else {
      app[field] = event.target.value;
    }
  }

  get statusOptions() {
    return this.statuses;
  }

  get invalid() {
    // TODO always comes true.  validation can go here
    return false;
  }

  toggleAppliedAt() {
    this.showAppliedAt = this.model.status === 'Applied';
  }

  @action saveApplication(event) {
    event?.preventDefault();
    if (!this.selectedJobPost) {
      this.flashMessages.warning('Please select a job post.');
      return;
    }
    this.model.jobPost = this.selectedJobPost
      ? this.store.peekRecord('job-post', this.selectedJobPost?.id)
      : undefined;
    this.model.resume = this.selectedResume
      ? this.store.peekRecord('resume', this.selectedResume?.id)
      : undefined;
    this.model.coverLetter = this.selectedCoverLetter
      ? this.store.peekRecord('cover-letter', this.selectedCoverLetter.id)
      : undefined;

    if (this.model.company === null) {
      this.flashMessages.warning('No company provided.');
      return;
    }

    this.model
      .save()
      .then((app) => {
        this.flashMessages.success('Application saved.');
        return app;
      })
      .then((app) => this.router.transitionTo('job-applications.show', app.id))
      .catch((error) => this.flashMessages.danger(error));
  }

  @action updateStatus(status) {
    this.selectedStatus = status;
    this.model.status = status;
    this.toggleAppliedAt();
  }

  @action updateCoverLetter(coverLetter) {
    this.selectedCoverLetter = coverLetter;
  }

  @action updateResume(resume) {
    this.selectedResume = resume;
  }

  @action updateJobPost(jobPost) {
    this.selectedJobPost = jobPost;
  }
}
