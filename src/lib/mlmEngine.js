import connectToDatabase from '@/lib/mongoose';
import User from '@/models/User';
import Order from '@/models/Order';
import Commission from '@/models/Commission';
import MLMSettings from '@/models/MLMSettings';

/**
 * Checks whether a sponsor currently has an active subscription.
 * Inactive sponsors are NOT qualified to earn commissions from downlines.
 */
export async function isSponsorSubscriptionActive(sponsor) {
  if (!sponsor) return false;

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const activeOrder = await Order.findOne({
    $or: [
      { userId: sponsor._id },
      { 'customer.email': sponsor.email?.toLowerCase() },
    ],
    orderType: 'subscription',
    paymentStatus: 'paid',
    status: { $ne: 'cancelled' },
    createdAt: { $gte: thirtyDaysAgo },
  })
    .sort({ createdAt: -1 })
    .select('createdAt')
    .lean();

  const hasNewerActiveOrder = Boolean(
    activeOrder &&
      (!sponsor.subscriptionUpdatedAt ||
        new Date(activeOrder.createdAt) > new Date(sponsor.subscriptionUpdatedAt))
  );

  const isSubActive =
    sponsor.subscriptionStatus === 'cancelled'
      ? hasNewerActiveOrder
      : Boolean(
          sponsor.hasActiveSubscription ||
            sponsor.subscriptionStatus === 'active' ||
            activeOrder
        );

  return Boolean(isSubActive);
}

/**
 * Get or create current Affiliate Commission Settings
 */
export async function getMLMSettings() {
  await connectToDatabase();
  let settings = await MLMSettings.findOne({ settingKey: 'default_mlm_config' });
  if (!settings) {
    settings = await MLMSettings.create({
      settingKey: 'default_mlm_config',
      levels: [
        { level: 1, amount: 10, percentage: 10, label: 'Direct Sponsor (Level 1)' },
        { level: 2, amount: 8, percentage: 8, label: 'Sub-tier 1 (Level 2)' },
        { level: 3, amount: 6, percentage: 6, label: 'Sub-tier 2 (Level 3)' },
        { level: 4, amount: 6, percentage: 6, label: 'Sub-tier 3 (Level 4)' },
      ],
      isMLMActive: true,
      dropshipSettings: {
        targetUrl: '',
        autoForward: true,
      },
    });
  }
  return settings;
}

/**
 * Distribute 4-Level Commissions for an Order
 * @param {Object} order - The saved order document
 * @param {String} referralCode - Referral code used by customer (if any)
 * @returns {Array} - List of commissions created
 */
export async function distribute4LevelCommissions(order, referralCode) {
  if (!order || order.paymentStatus !== 'paid') {
    return { success: false, message: 'Commissions cannot be distributed for unpaid orders' };
  }
  if (!referralCode) {
    return { success: false, message: 'No referral code associated with order' };
  }

  await connectToDatabase();
  const settings = await getMLMSettings();

  if (!settings.isMLMActive) {
    return { success: false, message: 'Affiliate commission system is currently paused in settings' };
  }

  // Find the direct sponsor (Level 1)
  const directSponsor = await User.findOne({
    referralCode: referralCode.toUpperCase().trim(),
  });

  if (!directSponsor) {
    return { success: false, message: `Sponsor with code ${referralCode} not found` };
  }

  // Prevent self-referral commissions
  const isSelfReferral =
    (order.userId && String(directSponsor._id) === String(order.userId)) ||
    (order.customer?.email &&
      directSponsor.email &&
      directSponsor.email.toLowerCase().trim() === order.customer.email.toLowerCase().trim());

  if (isSelfReferral) {
    return { success: false, message: 'Self-referral commissions are not permitted' };
  }

  // Atomic idempotency lock so concurrent confirmation requests cannot double-pay commissions
  const claimedOrder = await Order.findOneAndUpdate(
    { _id: order._id, commissionsDistributed: { $ne: true } },
    { $set: { commissionsDistributed: true } },
    { new: false }
  );
  if (!claimedOrder) {
    return { success: false, message: 'Commissions already distributed for this order' };
  }

  const commissionsCreated = [];
  let currentSponsor = directSponsor;
  const orderAmount = order.subtotal || order.total || 0;
  let totalCommissionsDistributed = 0;

  // Traverse up to 4 levels
  for (let currentLevel = 1; currentLevel <= 4; currentLevel++) {
    if (!currentSponsor) break;

    // Fixed dollar commission per box for each level: L1=$10, L2=$8, L3=$6, L4=$6 (defined on website & configurable in Admin)
    const levelSetting = (settings.levels || []).find((l) => l.level === currentLevel);
    const fallbackFixed = currentLevel === 1 ? 10 : currentLevel === 2 ? 8 : 6;
    const perBoxCommission = Number(levelSetting?.amount ?? levelSetting?.percentage ?? fallbackFixed);
    const totalBoxes = (order.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 1), 0) || 1;
    const percentage = perBoxCommission;
    const commissionAmount = parseFloat((perBoxCommission * totalBoxes).toFixed(2));

    if (commissionAmount > 0) {
      // QUALIFICATION CHECK: Sponsor must have an active subscription to earn commissions
      const isQualified = await isSponsorSubscriptionActive(currentSponsor);

      if (isQualified) {
        // 1. Create approved commission record
        const commissionDoc = await Commission.create({
          orderId: order._id,
          orderNumber: order.orderNumber,
          beneficiaryId: currentSponsor._id,
          beneficiaryName: currentSponsor.name,
          buyerName: order.customer?.name || 'Customer',
          buyerReferralCode: referralCode,
          level: currentLevel,
          percentage,
          orderAmount,
          commissionAmount,
          status: 'approved',
        });

        commissionsCreated.push(commissionDoc);
        totalCommissionsDistributed += commissionAmount;

        // 2. Update sponsor wallet balance & total earnings
        await User.findByIdAndUpdate(currentSponsor._id, {
          $inc: {
            walletBalance: commissionAmount,
            totalEarnings: commissionAmount,
            totalSalesVolume: orderAmount,
          },
        });

        // Update rank if milestone reached
        await checkAndUpgradeRank(currentSponsor._id);
      } else {
        // Sponsor's subscription is inactive: Commission is forfeited ($0 to wallet)
        const forfeitedDoc = await Commission.create({
          orderId: order._id,
          orderNumber: order.orderNumber,
          beneficiaryId: currentSponsor._id,
          beneficiaryName: currentSponsor.name,
          buyerName: order.customer?.name || 'Customer',
          buyerReferralCode: referralCode,
          level: currentLevel,
          percentage,
          orderAmount,
          commissionAmount,
          status: 'cancelled',
        });

        commissionsCreated.push(forfeitedDoc);
      }
    }

    // Move to next sponsor in lineage (Level 2, 3, 4)
    if (currentSponsor.sponsorId) {
      currentSponsor = await User.findById(currentSponsor.sponsorId);
    } else if (currentSponsor.sponsorCode) {
      currentSponsor = await User.findOne({ referralCode: currentSponsor.sponsorCode });
    } else {
      currentSponsor = null;
    }
  }

  return {
    success: true,
    count: commissionsCreated.length,
    totalPaid: totalCommissionsDistributed,
    commissions: commissionsCreated,
  };
}

// Backward compatibility alias
export const distribute5LevelCommissions = distribute4LevelCommissions;

/**
 * Check & Upgrade Member Rank based on volume
 */
async function checkAndUpgradeRank(userId) {
  const user = await User.findById(userId);
  if (!user) return;

  let newRank = user.rank;
  if (user.totalSalesVolume >= 10000) newRank = 'Diamond Founder';
  else if (user.totalSalesVolume >= 5000) newRank = 'Platinum Master';
  else if (user.totalSalesVolume >= 2000) newRank = 'Gold Sommelier';
  else if (user.totalSalesVolume >= 500) newRank = 'Silver Roaster';

  if (newRank !== user.rank) {
    user.rank = newRank;
    await user.save();
  }
}

/**
 * Fetch complete 4-Level Downline for a User
 */
export async function get4LevelDownline(userId) {
  await connectToDatabase();
  const rootUser = await User.findById(userId).lean();
  if (!rootUser) return null;

  const downline = {
    level1: [],
    level2: [],
    level3: [],
    level4: [],
    totalMembers: 0,
    totalDownlineVolume: 0,
  };

  const memberFields =
    'name email referralCode sponsorId sponsorCode rank hasActiveSubscription subscriptionStatus totalSalesVolume totalEarnings createdAt';

  // Level 1: Direct referrals
  const l1Users = await User.find({
    $or: [{ sponsorId: userId }, { sponsorCode: rootUser.referralCode }],
  })
    .select(memberFields)
    .lean();
  downline.level1 = l1Users;

  const getNextLevel = async (parentIds, parentCodes) => {
    if (parentIds.length === 0 && parentCodes.length === 0) return [];
    return await User.find({
      $or: [{ sponsorId: { $in: parentIds } }, { sponsorCode: { $in: parentCodes } }],
    })
      .select(memberFields)
      .lean();
  };

  // Level 2
  const l1Ids = l1Users.map((u) => u._id);
  const l1Codes = l1Users.map((u) => u.referralCode);
  downline.level2 = await getNextLevel(l1Ids, l1Codes);

  // Level 3
  const l2Ids = downline.level2.map((u) => u._id);
  const l2Codes = downline.level2.map((u) => u.referralCode);
  downline.level3 = await getNextLevel(l2Ids, l2Codes);

  // Level 4
  const l3Ids = downline.level3.map((u) => u._id);
  const l3Codes = downline.level3.map((u) => u.referralCode);
  downline.level4 = await getNextLevel(l3Ids, l3Codes);

  downline.totalMembers =
    downline.level1.length +
    downline.level2.length +
    downline.level3.length +
    downline.level4.length;

  return downline;
}

// Backward compatibility alias
export const get5LevelDownline = get4LevelDownline;
