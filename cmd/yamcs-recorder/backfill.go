package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"time"

	otellog "go.opentelemetry.io/otel/log"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	"google.golang.org/grpc"

	"github.com/nasa/hermes/internal/recorder/convert"
	"github.com/nasa/hermes/internal/recorder/store"
	"github.com/nasa/hermes/internal/recorder/yamcs"
	"github.com/nasa/hermes/internal/yamcspb/protobuf/events"
	"github.com/nasa/hermes/internal/yamcspb/protobuf/processing"
)

// backfillMargin is how long before the newest stored generation time we
// start catching up, for values stamped by a clock behind the one that
// stamped it, such as YAMCS's own clock next to the flight software's.
const backfillMargin = time.Minute

// backfillWindow is how much generation time each replay covers. The plugin
// ends a stream that falls 8 MiB behind, so we read a whole window before we
// store or export any of it, and keep windows well under 8 MiB. At the BigData
// test deployment's rate of about 300 KB a minute, one is about 1.5 MB.
const backfillWindow = 5 * time.Minute

// backfillLimit is the longest span we catch up on, about 2,000 windows.
const backfillLimit = 7 * 24 * time.Hour

// inWindows calls replay for consecutive windows of backfillWindow from start
// on. YAMCS replays a window from its start up to but not including its end.
// The window that reaches end gets a zero end, which means no end, so it also
// covers anything generated later.
func inWindows(start, end time.Time, replay func(from, to time.Time) error) error {
	// start and end can come from clocks years apart, and stepping through
	// years of windows would keep us from recording live for days.
	if end.Sub(start) > backfillLimit {
		return fmt.Errorf("it would span %.0f days, more than 7", end.Sub(start).Hours()/24)
	}
	for from := start; ; from = from.Add(backfillWindow) {
		to := from.Add(backfillWindow)
		if !to.Before(end) {
			to = time.Time{}
		}
		if err := replay(from, to); err != nil || to.IsZero() {
			return err
		}
	}
}

// backfill stores the values YAMCS archived that were generated from start on,
// that we haven't stored and that the live subscription won't deliver. end is
// the newest generation time the live subscription started with.
func (r *recorder) backfill(ctx context.Context, conn grpc.ClientConnInterface, instance string, names []string, start, end time.Time, received map[store.Parameter]time.Time, subscribed time.Time) error {
	r.logger.Info("backfilling parameters", "from", start.UTC())
	rows := 0
	err := inWindows(start, end, func(from, to time.Time) error {
		window, err := r.replayParameters(ctx, conn, instance, names, from, to, received, subscribed)
		if err != nil && ctx.Err() == nil {
			// YAMCS 5.12.8 now and then fails to replay a window with no values
			// in it (IllegalStateException in ParameterRetrievalService), so we
			// try once more. A second failure ends the catch-up.
			window, err = r.replayParameters(ctx, conn, instance, names, from, to, received, subscribed)
		}
		if err != nil {
			return err
		}
		if len(window) > 0 {
			r.writeBatch(ctx, window)
		}
		for _, message := range window {
			rows += len(message)
		}
		return nil
	})
	if err != nil {
		return err
	}
	r.logger.Info("backfilled parameters", "rows", rows)
	return nil
}

// replayParameters returns the rows to store from the values YAMCS archived in
// one window, one slice per message.
func (r *recorder) replayParameters(ctx context.Context, conn grpc.ClientConnInterface, instance string, names []string, from, to time.Time, received map[store.Parameter]time.Time, subscribed time.Time) ([][]store.Row, error) {
	stream, err := yamcs.ReplayParameters(ctx, conn, instance, names, from, to)
	if err != nil {
		return nil, err
	}
	var window [][]store.Row
	for {
		data, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			return window, nil
		}
		if err != nil {
			return nil, fmt.Errorf("parameter replay ended: %w", err)
		}
		r.stats.values.Add(int64(len(data.Parameter)))
		converted, incomplete := r.conv.ArchivedRows(data)
		r.stats.incomplete.Add(int64(incomplete))
		// We skip values we stored already. The live subscription starts with
		// the value YAMCS received last of each parameter, so we also skip that
		// one and any received after it. For a parameter YAMCS has no value of,
		// the live subscription has everything received after we subscribed.
		converted = slices.DeleteFunc(r.withoutFPrimeTime(converted), func(row store.Row) bool {
			newest, ok := r.stored[row.Parameter]
			if ok && !row.GenerationTime.After(newest) {
				return true
			}
			end, ok := received[row.Parameter]
			if !ok {
				end = subscribed
			}
			return !row.AcquisitionTime.Time.Before(end)
		})
		if len(converted) > 0 {
			window = append(window, converted)
		}
	}
}

// cachedValues returns when YAMCS received each value in the first message of
// a parameter subscription, and the newest generation time among them.
func cachedValues(first *processing.SubscribeParametersData, instance string) (received map[store.Parameter]time.Time, newest time.Time) {
	rows, _, _ := convert.New(instance, slog.New(slog.DiscardHandler)).Rows(first)
	received = make(map[store.Parameter]time.Time)
	for _, row := range rows {
		if row.AcquisitionTime.Valid {
			received[row.Parameter] = row.AcquisitionTime.Time
		}
		if row.GenerationTime.After(newest) {
			newest = row.GenerationTime
		}
	}
	return received, newest
}

// backfillEvents exports the events YAMCS archived that were generated from
// start on. Events exported before, by an earlier run or the live
// subscription, become identical records, and Loki keeps one copy. end is as
// for backfill.
func (r *recorder) backfillEvents(ctx context.Context, conn grpc.ClientConnInterface, instance string, start, end time.Time, eventLogger otellog.Logger, provider *sdklog.LoggerProvider) error {
	n := 0
	err := inWindows(start, end, func(from, to time.Time) error {
		window, err := replayEvents(ctx, conn, instance, from, to)
		if err != nil {
			return err
		}
		for _, e := range window {
			eventLogger.Emit(ctx, convert.LogRecord(e))
			r.stats.events.Add(1)
			n++
			// The provider drops its oldest record when 2048 are waiting, so
			// we export each 512. Export errors go to the handler main sets.
			if n%512 == 0 {
				if err := provider.ForceFlush(ctx); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	r.logger.Info("backfilled events", "from", start.UTC(), "events", n)
	return nil
}

// replayEvents returns the events YAMCS archived in one window.
func replayEvents(ctx context.Context, conn grpc.ClientConnInterface, instance string, from, to time.Time) ([]*events.Event, error) {
	stream, err := yamcs.ReplayEvents(ctx, conn, instance, from, to)
	if err != nil {
		return nil, err
	}
	var window []*events.Event
	for {
		e, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			return window, nil
		}
		if err != nil {
			return nil, fmt.Errorf("event replay ended: %w", err)
		}
		window = append(window, e)
	}
}

// newest returns the latest of times, or the zero time if there are none.
func newest(times map[store.Parameter]time.Time) time.Time {
	var t time.Time
	for _, v := range times {
		if v.After(t) {
			t = v
		}
	}
	return t
}
