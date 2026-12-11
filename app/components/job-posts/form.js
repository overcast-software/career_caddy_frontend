import Component from '@glimmer/component';
import { action } from '@ember/object';
import { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

export default class JobPostsFormComponent extends Component {
  @service store;
  @service flashMessages;
  @service router;
  @service currentUser;
  @service spinner;
  @service pollable;
  @tracked _selectedCompany = null;
  // Intermediary value for apply_url so fast typing doesn't get clobbered
  // by Ember-Data tracking re-renders. Mirrors the _selectedCompany shape:
  // null = "untouched, fall back to model"; "" = "user cleared it".
  @tracked _applyUrl = null;
  @tracked showDeleteConfirm = false;
  @tracked pasteText = '';
  @tracked reextracting = false;
  @tracked selectedDupTarget = null;
  @tracked dupSubmitting = false;

  // Canonical list — matches the backend's KNOWN_SOURCES constant. Kept
  // hardcoded because it rarely changes; the reports filter options
  // endpoint is the dynamic list, but the edit form wants a fixed set so
  // users don't invent free-text values.
  sourceOptions = ['manual', 'email', 'paste', 'scrape', 'chat', 'import'];

  get isStaff() {
    return this.currentUser.user?.isStaff;
  }

  // FRON-123: the federation Visibility/publish control is operator-only. Gate
  // the whole Visibility section on the same single-seam capability the
  // <JobPosts::PublishToggle> uses (currentUser.canPublishToFediverse) so
  // non-staff users see neither the toggle nor an orphaned section header.
  get canPublishToFediverse() {
    return this.currentUser.canPublishToFediverse;
  }

  // Visibility is now driven by <JobPosts::PublishToggle> in the template,
  // which calls the model's publish()/unpublish() verbs directly (immediate
  // effect, not Save-gated). The old isPublic getter + updateVisibility
  // action + AS2_PUBLIC import were removed with the <select>.

  get selectedCompany() {
    return this._selectedCompany ?? this.args.jobPost?.company;
  }

  get applyUrlInput() {
    return this._applyUrl ?? this.args.jobPost?.applyUrl ?? '';
  }

  @action
  updateApplyUrl(event) {
    this._applyUrl = event.target.value;
  }

  @action
  updateCompany(company) {
    this._selectedCompany = company;
    this.args.jobPost.company = company;
  }

  @action
  async searchCompanies(term) {
    const params = term ? { 'filter[query]': term } : {};
    const results = await this.store.query('company', params);
    return results.slice();
  }

  @action
  updateField(field, event) {
    this.args.jobPost[field] = event.target.value;
  }

  @action
  updateDateField(field, event) {
    // .value, not .valueAsDate: the input already speaks "YYYY-MM-DD",
    // which is what the date-only transform stores. valueAsDate hands
    // back a Date at UTC midnight, and reading that back with local
    // getters moved the saved date a day earlier west of UTC. CC-295.
    this.args.jobPost[field] = event.target.value || null;
  }

  @action
  addCompanyToJobPost(companyName) {
    const company = this.store.createRecord('company', { name: companyName });
    this._selectedCompany = company;
    this.args.jobPost.company = company;
    company
      .save()
      .then(() => this.flashMessages.success('Created company ' + company.name))
      .catch(() => this.flashMessages.danger('Failed to create company'));
  }

  @action
  submitEdit(event) {
    event.preventDefault();
    // Flush the apply_url intermediary onto the model. Null sentinel means
    // the user never touched the field — leave the model value alone so
    // a no-op save() doesn't mass-clear apply_url to "".
    if (this._applyUrl !== null) {
      this.args.jobPost.applyUrl = this._applyUrl;
    }
    return this.args.jobPost
      .save()
      .then(() => {
        // Reset intermediary so a subsequent save() reads the freshly
        // persisted model value rather than the stale staged input.
        this._applyUrl = null;
        this.flashMessages.success('Job post saved.');
        this.router.transitionTo('job-posts.show', this.args.jobPost);
      })
      .catch((error) => {
        this.flashMessages.danger(
          error?.errors?.[0]?.detail ?? 'Failed to save job post.',
        );
      });
  }

  @action
  cancel(event) {
    event?.preventDefault?.();
    this.router.transitionTo('job-posts.show', this.args.jobPost);
  }

  @action
  confirmDelete() {
    this.showDeleteConfirm = true;
  }

  @action
  cancelDelete() {
    this.showDeleteConfirm = false;
  }

  @action
  submitDelete() {
    this.showDeleteConfirm = false;
    this.args.jobPost
      .destroyRecord()
      .then(() => {
        // Do NOT call unloadRecord() after destroyRecord().
        // Ember Data 5+ destroyRecord() already evicts the identifier
        // and tears down inverses (e.g. Company.jobPosts). Calling
        // unloadRecord() runs that inverse-cleanup a SECOND time —
        // sibling JobPost rows on jp.index that share a Company via
        // the included payload see their async belongsTo('company')
        // proxy transiently resolve to null, and the index template
        // renders "missing company" until a hard refresh.
        // Cache invalidation for list-model.js fires off isDestroyed,
        // so the InfinityModel-cached jp.index drops the row on its
        // own next entry.
        this.flashMessages.success('Job post deleted.');
        this.router.transitionTo('job-posts.index');
      })
      .catch((error) => {
        if (error?.status !== 403) {
          this.flashMessages.danger('Failed to delete job post.');
        }
      });
  }

  get canReextract() {
    return !this.reextracting && this.pasteText.trim().length > 0;
  }

  @action
  updatePasteText(event) {
    this.pasteText = event.target.value;
  }

  @action
  reextractFromPaste() {
    if (!this.canReextract) return;
    this.reextracting = true;
    this.flashMessages.info('Queued re-extraction — watching for completion.');
    this.args.jobPost
      .reextract({ text: this.pasteText })
      .then((scrape) => {
        if (!scrape || this.pollable.isTerminal(scrape)) {
          this.flashMessages.clearMessages();
          this.flashMessages.success('Re-extract complete.');
          this._refreshJobPost();
          this.pasteText = '';
          this.reextracting = false;
          return;
        }
        this.spinner.begin({ label: 'Re-extracting…' });
        scrape.poll({
          successMessage: 'Re-extract complete — fields refreshed.',
          failedMessage: 'Re-extract failed.',
          onComplete: () => {
            this._refreshJobPost();
            this.flashMessages.clearMessages();
            this.flashMessages.success(
              'Re-extract complete — fields refreshed.',
            );
            this.pasteText = '';
            this.reextracting = false;
          },
          onFailed: () => {
            this.flashMessages.clearMessages();
            this.flashMessages.danger(
              'Re-extract failed — try a cleaner copy of the page.',
            );
            this.reextracting = false;
          },
          onError: () => {
            this.flashMessages.clearMessages();
            this.flashMessages.danger('Lost connection while re-extracting.');
            this.reextracting = false;
          },
        });
      })
      .catch((error) => {
        this.flashMessages.clearMessages();
        const detail = error?.errors?.[0]?.detail ?? 'Re-extract failed.';
        this.flashMessages.danger(detail);
        this.reextracting = false;
      });
  }

  _refreshJobPost() {
    const id = this.args.jobPost?.id;
    if (!id) return;
    this.store.findRecord('job-post', id, { reload: true }).catch(() => {});
  }

  _lastTerm = null;
  _lastResults = null;

  searchJobPosts = async (term) => {
    const trimmed = (term || '').trim();
    if (trimmed.length < 2) return [];
    if (trimmed === this._lastTerm) return this._lastResults;
    const results = await this.store.query('job-post', {
      'filter[query]': trimmed,
      include: 'company',
      'fields[company]': 'name',
      'page[size]': 20,
    });
    const own = this.args.jobPost?.id;
    const out = [];
    for (const p of results) {
      if (p.id !== own) out.push(p);
    }
    this._lastTerm = trimmed;
    this._lastResults = out;
    return out;
  };

  // Two-step dup picker: PowerSelect onChange just stages the target so
  // staff can decide between "Mark as duplicate" (quick) and
  // "Compare side-by-side" (open /admin/dedupe/:a/compare/:b for
  // field-level review). The old behavior — immediate mark on select —
  // had no escape hatch if you mis-clicked.
  @action
  selectDupTarget(target) {
    this.selectedDupTarget = target;
  }

  @action
  clearDupTarget() {
    this.selectedDupTarget = null;
  }

  @action
  confirmMarkAsDuplicate() {
    const target = this.selectedDupTarget;
    if (!target) return;
    if (this.dupSubmitting) return;
    this.dupSubmitting = true;
    this.args.jobPost
      // JobPost ids are opaque NanoID strings (CC-77 #79) — send as-is.
      .markDuplicateOf({ target_id: target.id })
      .then(() => {
        this.flashMessages.success(`Marked as duplicate of #${target.id}.`);
        this.selectedDupTarget = null;
        this._refreshJobPost();
      })
      .catch((error) => {
        const detail =
          error?.errors?.[0]?.detail ?? 'Failed to mark as duplicate.';
        this.flashMessages.danger(detail);
      })
      .finally(() => {
        this.dupSubmitting = false;
      });
  }

  @action
  unlinkDuplicate() {
    if (this.dupSubmitting) return;
    this.dupSubmitting = true;
    this.args.jobPost
      .unlinkDuplicate()
      .then(() => {
        this.flashMessages.success('Unlinked.');
        this._refreshJobPost();
      })
      .catch((error) => {
        const detail = error?.errors?.[0]?.detail ?? 'Failed to unlink.';
        this.flashMessages.danger(detail);
      })
      .finally(() => {
        this.dupSubmitting = false;
      });
  }

  @action
  promoteCanonical() {
    if (this.dupSubmitting) return;
    this.dupSubmitting = true;
    this.args.jobPost
      .promoteCanonical()
      .then(() => {
        this.flashMessages.success('Promoted to canonical.');
        this._refreshJobPost();
      })
      .catch((error) => {
        const detail = error?.errors?.[0]?.detail ?? 'Failed to promote.';
        this.flashMessages.danger(detail);
      })
      .finally(() => {
        this.dupSubmitting = false;
      });
  }

  @action
  nuclearDelete() {
    this.showDeleteConfirm = false;
    const jobPost = this.args.jobPost;
    jobPost
      .nuclearDelete()
      .then(() => {
        // nuclearDelete() is a verb-DELETE via apiAction — the api
        // performs the cascade server-side but Ember Data isn't told
        // to evict the record. Flip isDeleted via deleteRecord() so
        // list-model.js _hasDestroyedRecord drops the cached
        // InfinityModel on next jp.index entry. Do NOT call
        // unloadRecord(): the identifier-eviction triggers a second
        // inverse-cleanup pass on Company.jobPosts that transiently
        // null-out the company belongsTo on sibling rows (the
        // "freaks out, claims missing company" symptom).
        jobPost.deleteRecord();
        this.flashMessages.success('Job post and all children deleted.');
        this.router.transitionTo('job-posts.index');
      })
      .catch(() => {
        this.flashMessages.danger('Nuclear delete failed.');
      });
  }
}
