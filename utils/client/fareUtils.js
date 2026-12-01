import { uniqBy } from 'lodash';
import { isCallAgencyLeg, isTaxiLeg } from './legUtils';

// TODO: support for currency
export function formatFare(fare) {
  return `${fare.price.toFixed(2)} €`.replace('.', ',');
}

/**
 * OTP returns one fare product per rider category and fare medium for the same ticket, in no
 * useful order. Keep only the default rider category (when the product says which it is for) and
 * put the products in the order of config.fareMediaPreference (a list of fare medium ids, best
 * first; media not listed go last), so that fareProducts[0] is the one to show.
 *
 * Within one medium, a product that covers several legs (a through fare from
 * fare_leg_join_rules, or a ticket that a transfer rule extends to the next leg) goes first.
 * OTP marks such a ticket by giving it the same fare product use id on each leg; usesPerId maps
 * a use id to the number of legs it is on. getFaresFromLegs then shows that ticket once.
 */
export const preferredFareProducts = (fareProducts, config, usesPerId = {}) => {
  const rank = fp => {
    const i = (config.fareMediaPreference || []).indexOf(fp.product.medium?.id);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const legsCovered = fp => usesPerId[fp.id] || 1;
  const forDefaultCategory = fareProducts.filter(
    fp => !fp.product.riderCategory || fp.product.riderCategory.isDefault,
  );
  return forDefaultCategory
    .map((fp, i) => ({ fp, i }))
    .sort(
      (a, b) =>
        rank(a.fp) - rank(b.fp) ||
        legsCovered(b.fp) - legsCovered(a.fp) ||
        a.i - b.i,
    )
    .map(x => x.fp);
};

/**
 * All prices of one ticket, for the "all fares" disclosure. OTP returns a product per rider
 * category and fare medium; the ones that are the same ticket share their display name
 * (config.fareMapping). Returns one entry per rider category (default category first), each with
 * its prices per fare medium in config.fareMediaPreference order.
 */
export const getFareOptions = (allProducts, ticketName, config) => {
  const rank = fp => {
    const i = (config.fareMediaPreference || []).indexOf(fp.product.medium?.id);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const categories = new Map();
  (allProducts || [])
    .filter(fp => config.fareMapping(fp.product.id) === ticketName)
    .sort((a, b) => rank(a) - rank(b))
    .forEach(fp => {
      const cat = fp.product.riderCategory || {
        id: 'default',
        name: null,
        isDefault: true,
      };
      if (!categories.has(cat.id)) {
        categories.set(cat.id, { ...cat, prices: [] });
      }
      const { prices } = categories.get(cat.id);
      const mediumId = fp.product.medium?.id;
      if (!prices.some(p => p.mediumId === mediumId)) {
        prices.push({
          mediumId,
          mediumName: fp.product.medium?.name || mediumId,
          amount: fp.product.price.amount,
        });
      }
    });
  return [...categories.values()].sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault),
  );
};

export const getFaresFromLegs = (legs, config) => {
  if (
    !Array.isArray(legs) ||
    legs.size === 0 ||
    !config.showTicketInformation
  ) {
    return null;
  }
  const availableTickets = Object.values(config.availableTickets)
    .map(r => Object.keys(r))
    .flat();
  const availableProducts = legs.map(leg =>
    leg.fareProducts.filter(fp => availableTickets.includes(fp.product.id)),
  );
  const usesPerId = {};
  availableProducts.flat().forEach(fp => {
    usesPerId[fp.id] = (usesPerId[fp.id] || 0) + 1;
  });
  const filteredLegs = legs.map((leg, i) => ({
    ...leg,
    fareProducts: preferredFareProducts(
      availableProducts[i],
      config,
      usesPerId,
    ),
    allFareProducts: availableProducts[i],
  }));

  const knownFareLegs = uniqBy(
    filteredLegs.filter(l => l.fareProducts.length > 0),
    'fareProducts[0].id',
  ).map(leg => ({
    fareProducts: leg.fareProducts,
    agency: leg.route.agency,
    price: leg.fareProducts[0].product.price.amount,
    ticketName: config.fareMapping(leg.fareProducts[0].product.id),
    options: getFareOptions(
      leg.allFareProducts,
      config.fareMapping(leg.fareProducts[0].product.id),
      config,
    ),
  }));

  // Legs that have empty fares but still have a route, i.e. transit legs
  // Never show unknown fares for taxi legs
  const unknownFareLegs = filteredLegs
    .filter(l => l.fareProducts.length === 0 && l.route && !isTaxiLeg(l))
    .map(leg => ({
      agency: {
        fareUrl: leg.route.agency.fareUrl,
        gtfsId: leg.route.agency.gtfsId,
        name: leg.route.agency.name,
      },
      isUnknown: true,
      routeGtfsId: leg.route.gtfsId,
      routeName: leg.route.longName,
    }));
  return [...knownFareLegs, ...unknownFareLegs];
};

/**
 * Returns alternative fares that cost as much as the one given by OpenTripPlanner
 *
 * @param {*} zones zones that are visited.
 * @param {*} currentFares fare given by OpenTripPlanner.
 * @param {*} allFares all fare options.
 */
export const getAlternativeFares = (zones, currentFares, allFares) => {
  const alternativeFares = [];
  if (zones.length === 1 && currentFares.length === 1 && allFares) {
    const { fareProducts } = currentFares[0];
    const fareId = fareProducts[0].product.id;
    const ticketFeed = fareId.split(':')[0];
    const faresForFeed = allFares[ticketFeed];
    if (faresForFeed && faresForFeed[fareId]) {
      const ticketPrice = faresForFeed[fareId].price;
      Object.keys(faresForFeed).forEach(key => {
        const fareInfo = faresForFeed[key];
        if (
          key !== fareId &&
          fareInfo.zones.includes(zones[0]) &&
          fareInfo.price === ticketPrice
        ) {
          alternativeFares.push(key.split(':')[1]);
        }
      });
    }
  }
  return alternativeFares;
};

/**
 * This function resolves if fare info should be shown.
 * Fare information is shown if showTicketInformation is true in config
 * and availableTickets includes tickets for some feedId from config.
 *
 * @param {*} config configuration.
 */
export const shouldShowFareInfo = (config, legs, fares) => {
  if (fares && config.hideUnknownFares && fares.some(fare => fare.isUnknown)) {
    return false;
  }
  if (
    config.externalFareRouteIds &&
    legs?.some(
      leg =>
        leg.route &&
        config.externalFareRouteIds.includes(leg.route.gtfsId.split(':')[1]),
    )
  ) {
    return false;
  }

  if (
    legs?.some(
      leg =>
        isCallAgencyLeg(leg) &&
        leg.route &&
        config.flex.internal.agencies.includes(leg.route.agency.gtfsId),
    )
  ) {
    return false;
  }

  return (
    config.showTicketInformation &&
    config.availableTickets &&
    Array.isArray(config.feedIds) &&
    config.feedIds.some(feedId => config.availableTickets[feedId])
  );
};

export const shouldShowFarePurchaseInfo = (config, breakpoint, fares) => {
  const unknownFares = fares?.some(fare => fare.isUnknown);
  // Windows phones or Huawei should only show ticket information.
  const { userAgent } = navigator;
  const huaweiPattern = /(?:huaweibrowser|huawei|emui|hmscore|honor)/i;
  const windowsPattern = /windows phone/i;
  if (huaweiPattern.test(userAgent) || windowsPattern.test(userAgent)) {
    return false;
  }

  return (
    (!config.showTicketLinkOnlyWhenTesting ||
      window.localStorage
        .getItem('favouriteStore')
        ?.includes('Lippulinkkitestaus2025')) &&
    !unknownFares &&
    fares?.length === 1 &&
    config.ticketPurchaseLink &&
    config.ticketLinkOperatorCode &&
    config.availableTickets &&
    breakpoint !== 'large'
  );
};

/**
 *  Returns a string that contains the ticket type(s) for the itinerary.
 *  If there are multiple fares, they are separated by semicolons.
 *  If there are alternative fares, they are separated by commas.
 *  If there are any unknown fares, an empty string is returned.
 * @param {*} legs
 * @param {*} zones
 * @param {*} config
 * @returns
 */
export const getTicketString = (legs, zones, config) => {
  const fares = getFaresFromLegs(legs, config);
  let ticket =
    !fares || fares.some(fare => fare.isUnknown)
      ? ''
      : fares.map(fare => fare.ticketName).join(';');

  if (ticket) {
    const alternativeTickets = getAlternativeFares(
      zones,
      fares,
      config.availableTickets,
    ).join(',');
    if (alternativeTickets) {
      ticket += `,${alternativeTickets}`;
    }
  }
  return ticket;
};
