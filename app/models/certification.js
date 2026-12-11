import Model, { attr, belongsTo } from '@ember-data/model';

export default class CertificationModel extends Model {
  @attr('string') issuer;
  @attr('string') title;
  @attr('string') content;
  // DateField on the api — a calendar date, not an instant. The
  // date-only transform keeps it a "YYYY-MM-DD" string end to end, so
  // nothing builds a Date at UTC midnight that then reads back a day
  // early under the PST policy in utils/tz.js. CC-296.
  @attr('date-only') issueDate;

  @belongsTo('resume', { async: true, inverse: 'certifications' }) resume;
}
