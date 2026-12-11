import Model, { attr, belongsTo, hasMany } from '@ember-data/model';
import { apiAction } from 'career-caddy-frontend/utils/api-action';

export default class ExperienceModel extends Model {
  @attr('string') location;
  @attr('string') title;
  @attr('string') summary;
  // DateField on the api — a calendar date, not an instant. The
  // date-only transform keeps it a "YYYY-MM-DD" string end to end, so
  // nothing builds a Date at UTC midnight that then reads back a day
  // early under the PST policy in utils/tz.js. CC-296.
  @attr('date-only') startDate;
  @attr('date-only') endDate;
  @belongsTo('resume', { async: true, inverse: 'experiences' }) resume;
  @belongsTo('company', { async: true, inverse: 'experiences' }) company;
  @hasMany('description', { async: true, inverse: null }) descriptions;

  reorderDescriptions(descriptionIds) {
    return apiAction(this, {
      method: 'POST',
      path: 'reorder-descriptions',
      data: { description_ids: descriptionIds },
    });
  }
}
