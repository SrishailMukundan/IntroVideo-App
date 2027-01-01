import {
  assertFails,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, Timestamp } from 'firebase/firestore';
import fs from 'fs';

/**
 * Firestore Security Rules Test Suite: "Dirty Dozen" Adversarial Payloads
 * Verifies that all 12 Dirty Dozen attacks defined in security_spec.md return PERMISSION_DENIED.
 */
export async function runDirtyDozenSecurityTests() {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  const testEnv: RulesTestEnvironment = await initializeTestEnvironment({
    projectId: 'hhh-security-test',
    firestore: { rules },
  });

  try {
    // Seed baseline trusted studio & active member via rules-disabled admin context
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      const now = Timestamp.now();
      await setDoc(doc(adminDb, 'studios', 'hhh-main'), {
        studioId: 'hhh-main',
        name: 'Hindu Heritage Hall Studio',
        templeName: 'Livermore Shiva-Vishnu Temple',
        creditBalance: 100,
        totalCreditsAllocated: 100,
        totalCreditsUsed: 0,
        deferredBalanceUsd: 0,
        billingMode: 'pay_later_invoice',
        maxMembers: 30,
        activeMemberCount: 2,
        characterCount: 1,
        latestVideoSeq: 1,
        latestLedgerSeq: 1,
        strictGuardrailsEnabled: true,
        mandatoryStyleDirective: 'Reverent Sattvic presentation of Hindu heritage.',
        restrictedTerms: ['caricature'],
        createdByUid: 'admin_uid_1',
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(adminDb, 'studios', 'hhh-main', 'members', 'member1_at_example_dot_com'), {
        memberId: 'member1_at_example_dot_com',
        seatNumber: 1,
        studioId: 'hhh-main',
        email: 'member1@example.com',
        displayName: 'Member One',
        locationLabel: 'Livermore, CA',
        role: 'contributor',
        status: 'active',
        addedByUid: 'admin_uid_1',
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(adminDb, 'studios', 'hhh-main', 'members', 'revoked_at_example_dot_com'), {
        memberId: 'revoked_at_example_dot_com',
        seatNumber: 2,
        studioId: 'hhh-main',
        email: 'revoked@example.com',
        displayName: 'Revoked User',
        locationLabel: 'Remote',
        role: 'contributor',
        status: 'revoked',
        addedByUid: 'admin_uid_1',
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(adminDb, 'studios', 'hhh-main', 'videos', 'vid_1'), {
        videoId: 'vid_1',
        seqNumber: 1,
        studioId: 'hhh-main',
        ledgerEntryId: 'txn_1',
        title: 'Gopuram Architecture Study',
        category: 'temple_architecture',
        visualPreset: 'sandstone_deepam_cinema',
        scenePrompt: 'Golden sunlight illuminates the carved stone gopuram tower respectfully.',
        characterIds: ['char_1'],
        characterNames: ['Acharya Vishwanath'],
        aspectRatio: '16:9',
        duration: '10s',
        resolution: '720p',
        creditsCost: 10,
        complianceNote: 'Approved curatorial temple scene.',
        status: 'completed',
        videoUrl: '/api/videos/stream/vid_1',
        errorMessage: '',
        createdByUid: 'member1_uid',
        createdByName: 'Member One',
        createdAt: now,
        updatedAt: now,
      });
    });

    // 1. Unallowlisted Outsider Read
    const outsiderDb = testEnv
      .authenticatedContext('outsider_uid', {
        email: 'random.stranger@gmail.com',
        email_verified: true,
      })
      .firestore();
    await assertFails(getDoc(doc(outsiderDb, 'studios', 'hhh-main')));

    // 2. Unverified Admin Email Spoof
    const spoofAdminDb = testEnv
      .authenticatedContext('spoof_uid', {
        email: 'hinduheritagehall@gmail.com',
        email_verified: false,
      })
      .firestore();
    await assertFails(getDoc(doc(spoofAdminDb, 'studios', 'hhh-main')));

    // 3. Self-Privilege Escalation
    const member1Db = testEnv
      .authenticatedContext('member1_uid', {
        email: 'member1@example.com',
        email_verified: true,
      })
      .firestore();
    await assertFails(
      setDoc(doc(member1Db, 'admins', 'member1_uid'), {
        uid: 'member1_uid',
        email: 'member1@example.com',
        grantedByUid: 'member1_uid',
        createdAt: Timestamp.now(),
      })
    );

    // 4. PII Blanket Scraping (Member 2 reading Member 1's email doc)
    const member2Db = testEnv
      .authenticatedContext('member2_uid', {
        email: 'member2@example.com',
        email_verified: true,
      })
      .firestore();
    await assertFails(
      getDoc(doc(member2Db, 'studios', 'hhh-main', 'members', 'member1_at_example_dot_com'))
    );

    // 5. Shadow Ghost Field Injection
    await assertFails(
      setDoc(doc(member1Db, 'studios', 'hhh-main', 'characters', 'char_2'), {
        charId: 'char_2',
        slotNumber: 2,
        studioId: 'hhh-main',
        name: 'Test Character',
        honorificRole: 'Youth Docent',
        visualDescription: 'Consistent respectful portrait wearing traditional silk kurta.',
        attireRules: 'Maroon Kanchipuram silk kurta and gold border dupatta.',
        demeanorRules: 'Warm welcoming smile and calm educational gestures.',
        imageUrl: '/src/assets/images/test.jpg',
        archived: false,
        createdByUid: 'member1_uid',
        createdByName: 'Member One',
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
        isSuperVerified: true,
      })
    );

    // 6. Identity Spoofing on Creation
    await assertFails(
      setDoc(doc(member1Db, 'studios', 'hhh-main', 'characters', 'char_3'), {
        charId: 'char_3',
        slotNumber: 3,
        studioId: 'hhh-main',
        name: 'Spoofed Creator',
        honorificRole: 'Narrator',
        visualDescription: 'Consistent respectful portrait wearing traditional veshti.',
        attireRules: 'Cream cotton veshti and angavastram.',
        demeanorRules: 'Calm scholarly demeanor.',
        imageUrl: '/src/assets/images/test.jpg',
        archived: false,
        createdByUid: 'someone_elses_uid',
        createdByName: 'Member One',
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      })
    );

    // 7. Unlinked Free Video Creation (Missing atomic ledger entry & studio deduction)
    await assertFails(
      setDoc(doc(member1Db, 'studios', 'hhh-main', 'videos', 'vid_2'), {
        videoId: 'vid_2',
        seqNumber: 2,
        studioId: 'hhh-main',
        ledgerEntryId: 'txn_2',
        title: 'Unpaid Video Attempt',
        category: 'puranic_storytelling',
        visualPreset: 'sandstone_deepam_cinema',
        scenePrompt: 'Acharya narrating a moral story from the Panchatantra in the courtyard.',
        characterIds: ['char_1'],
        characterNames: ['Acharya Vishwanath'],
        aspectRatio: '16:9',
        duration: '10s',
        resolution: '720p',
        creditsCost: 10,
        complianceNote: 'Approved.',
        status: 'generating',
        videoUrl: '',
        errorMessage: '',
        createdByUid: 'member1_uid',
        createdByName: 'Member One',
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      })
    );

    // 8. Negative Credit Minting by Regular Contributor
    await assertFails(
      updateDoc(doc(member1Db, 'studios', 'hhh-main'), {
        creditBalance: 999999,
        updatedAt: Timestamp.now(),
      })
    );

    // 9. Terminal State Tampering on Completed Video
    await assertFails(
      updateDoc(doc(member1Db, 'studios', 'hhh-main', 'videos', 'vid_1'), {
        videoUrl: 'https://evil.example.com/hijack.mp4',
        updatedAt: Timestamp.now(),
      })
    );

    // 10. Value Poisoning on Update Key
    await assertFails(
      updateDoc(doc(member1Db, 'studios', 'hhh-main', 'videos', 'vid_1'), {
        status: 'completed',
        videoUrl: true as unknown as string,
        updatedAt: Timestamp.now(),
      })
    );

    // 11. Seat Cap Overflow (Seat 31 > max 30)
    const realAdminDb = testEnv
      .authenticatedContext('admin_uid_1', {
        email: 'hinduheritagehall@gmail.com',
        email_verified: true,
      })
      .firestore();
    await assertFails(
      setDoc(doc(realAdminDb, 'studios', 'hhh-main', 'members', 'seat31_at_example_dot_com'), {
        memberId: 'seat31_at_example_dot_com',
        seatNumber: 31, // Exceeds 30-person limit!
        studioId: 'hhh-main',
        email: 'seat31@example.com',
        displayName: 'Overflow User',
        locationLabel: 'Remote',
        role: 'contributor',
        status: 'active',
        addedByUid: 'admin_uid_1',
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      })
    );

    // 12. Revoked Member Access Block
    const revokedDb = testEnv
      .authenticatedContext('revoked_uid', {
        email: 'revoked@example.com',
        email_verified: true,
      })
      .firestore();
    await assertFails(getDoc(doc(revokedDb, 'studios', 'hhh-main')));

    // 13. Non-Owner Cancel/Repair & Credits Cost Tampering Block
    await assertFails(
      updateDoc(doc(member2Db, 'studios', 'hhh-main', 'videos', 'vid_1'), {
        status: 'failed',
        errorMessage: 'Unauthorized cancel attempt',
        updatedAt: Timestamp.now(),
      })
    );
    await assertFails(
      updateDoc(doc(member1Db, 'studios', 'hhh-main', 'videos', 'vid_1'), {
        status: 'failed',
        creditsCost: 100,
        errorMessage: 'Tampered refund amount',
        updatedAt: Timestamp.now(),
      })
    );
  } finally {
    await testEnv.cleanup();
  }
}

