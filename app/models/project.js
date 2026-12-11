import Model, { attr, belongsTo, hasMany } from '@ember-data/model';

export default class ProjectModel extends Model {
  @attr('string') title;
  @attr('string') description;
  // DateField on the api — a calendar date, not an instant. The
  // date-only transform keeps it a "YYYY-MM-DD" string end to end, so
  // nothing builds a Date at UTC midnight that then reads back a day
  // early under the PST policy in utils/tz.js. CC-296.
  @attr('date-only') startDate;
  @attr('date-only') endDate;
  @attr('boolean') isActive;
  @attr('number') order;
  @belongsTo('resume', { async: true, inverse: 'projects' }) resume;
  @hasMany('description', { async: true, inverse: null }) descriptions;
}
