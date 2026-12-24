package com.clinicscheduler.appointment.client;

import java.time.LocalDateTime;

/** What provider-service says about a slot it has just reserved; the authority on time and provider. */
public record ReservedSlot(Long providerId, LocalDateTime startTime, LocalDateTime endTime) {
}
