import Component from '@glimmer/component';
import { action } from '@ember/object';
import { toCalendarString } from 'career-caddy-frontend/utils/tz';

export default class ProjectsFormComponent extends Component {
  get project() {
    return this.args.project;
  }

  // Calendar strings via the date-only transform, which is the format
  // <input type="date"> already speaks. toCalendarString slices rather
  // than parsing, so no Date is constructed in either direction — the
  // same shape the experiences, educations and certifications forms use.
  get formattedStartDate() {
    return toCalendarString(this.project?.startDate);
  }

  get formattedEndDate() {
    return toCalendarString(this.project?.endDate);
  }

  @action updateField(field, event) {
    if (field === 'startDate' || field === 'endDate') {
      // .value, not .valueAsDate: the input already speaks "YYYY-MM-DD".
      // valueAsDate hands back a Date at UTC midnight, which read back
      // through a local-getter conversion lost a day west of UTC — so
      // every save/reopen/save cycle walked the date backwards. CC-296.
      this.project[field] = event.target.value || null;
    } else if (field === 'isActive') {
      this.project[field] = event.target.checked;
    } else {
      this.project[field] = event.target.value;
    }
  }
}
